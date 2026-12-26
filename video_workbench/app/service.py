"""用例层：把所有基础设施拼起来，对外只暴露 RPC。

这一层负责**装配顺序**和**跨模块规则**，不负责具体干活：

- 配置 → 数据库 → 仓储 → 事件 → 任务，顺序不能乱（任务要写库，库要读配置）；
- "保存设置"要同时做三件事：改内存、写文件、通知界面。少一步就是
  "看起来保存了但下次打开又回去了"或者"保存了但界面不变"。

Phase 0 只有骨架方法（信息、设置、框架、任务控制）。下载 / 转录 / 切片
等真实业务在后续阶段挂到同一个 ``jobs`` 上，不改这里的结构。
"""

from __future__ import annotations

import copy
import csv
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from importlib.util import find_spec
from pathlib import Path
from typing import Any, Callable, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from video_workbench import APP_NAME, __version__
from video_workbench.app.errors import ERROR_CODES, WBError
from video_workbench.app.events import EventBus
from video_workbench.app.jobs import (
    PIPELINE_JOB_TYPE,
    JobContext,
    JobManager,
    exit_conflict_error,
)
from video_workbench.app.rpc import Router
from video_workbench.config import (
    ASR_ENGINES,
    QUALITY_VALUES,
    SUMMARY_LANGUAGES,
    TRANSLATE_TARGETS,
    WorkbenchConfig,
    check_hotwords,
    normalize_quality,
    find_provider,
    parse_model_spec,
    render_config_text,
    resolve_provider_execution,
    resolve_task_model,
)
from video_workbench.core import (
    audio_mix,
    chapters_export,
    clip_longform,
    clip_presets,
    clip_refine,
    clip_ranges,
    clipper,
    copywriter,
    danmaku as danmaku_core,
    exporter,
    merger,
    nle,
    prompt_source,
    reframe,
    subtitle_context,
    subtitle_llm,
    subtitle_split,
    subtitles,
    summarizer,
    translator,
    waveform,
)
from video_workbench.core import bili_subs as bili_subs_core
from video_workbench.core import cover as cover_core
from video_workbench.core import bbdown_installer as bbdown_installer_mod
from video_workbench.core import downloader as downloader_mod
from video_workbench.core import ffmpeg_errors as ffmpeg_errors_core
from video_workbench.core import frames as frames_core
from video_workbench.core import legacy_import
from video_workbench.core import layout as layout_mod
from video_workbench.core import note_export
from video_workbench.core import onboard as onboard_core
from video_workbench.core import overview as overview_core
from video_workbench.core import proxy as proxy_core
from video_workbench.core import publisher as publisher_core
from video_workbench.core import recovery as recovery_core
from video_workbench.core import resolver as resolver_mod
from video_workbench.core import styles as styles_core
from video_workbench.core import summary_source as summary_source_mod
from video_workbench.core import subtitle_concurrency as subtitle_concurrency_mod
from video_workbench.core import task_modes as task_modes_mod
from video_workbench.core import youtube as youtube_core
from video_workbench.core.bili import default_gateway, map_bili_error
from video_workbench.infra import crispasr_runtime as crispasr_runtime_mod
from video_workbench.core.downloader import BACKENDS
from video_workbench.core.importer import import_videos
from video_workbench.core.importer import probe_drop as probe_drop_core
from video_workbench.core.probe import make_thumbnail, probe_file
from video_workbench.core.stages import STAGE_LABELS, STAGE_ORDER, stage_label
from video_workbench.core.transcriber import (
    format_srt,
    invalidate_cache as invalidate_transcribe_cache,
    make_transcribe_handler,
)
from video_workbench.infra import cookies as cookies_mod
from video_workbench.infra import fonts as fonts_mod
from video_workbench.infra import languages
from video_workbench.infra import log as log_mod
from video_workbench.infra import models as models_mod
from video_workbench.infra import resources as resources_mod
from video_workbench.infra.db import DB_LOCK, open_and_migrate, schema_version
from video_workbench.infra.db import now_iso as db_now_iso
from video_workbench.infra.ffmpeg import (
    FFmpeg,
    detect_encoder,
    detect_software_encoder,
    media_timeout,
    subtitle_filter,
)
from video_workbench.infra.files import (
    atomic_write_text,
    disk_usage,
    ensure_free_space,
    is_within,
    sanitize_name,
    reserve_output_pair,
    unique_path,
)
from video_workbench.infra.llm import (
    ChatClient,
    ChatError,
    probe_local_models,
    thinking_warning,
)
from video_workbench.infra.notecache import NoteCache
from video_workbench.infra.subtitle_cache import SubtitleCache
from video_workbench.infra.repo import Repo, RepoClosed, new_id
from video_workbench.infra.resources import (
    SOFTWARE_ENCODER,
    cached_nvidia,
    detect_nvidia_cuda,
    hardware_summary,
    heavy_concurrency,
    resolve_transcribe_device,
)
from video_workbench.workers.batch_worker import (
    BATCH_TYPE,
    CHILD_TYPE,
    failed_items,
    make_batch_handler,
)
from video_workbench.workers.download_worker import make_download_handler
from video_workbench.core.quality_guard import PLAYURL_ENDPOINT, parse_playurl_quality

#: NLE 专业通道「选路径 + 写工程 + 写伴生 SRT」的进程内临界区。
_NLE_EXPORT_LOCK = threading.Lock()


def _make_ffmpeg_progress(
    ctx: JobContext,
    *,
    total_ms: int,
    start: float,
    end: float,
    stage: str | None = None,
) -> Callable[[int], None] | None:
    """把 ffmpeg ``out_time_us`` 映射成 ``[start, end]`` 任务进度，带 1% / 1s 节流。"""
    if total_ms <= 0 or end <= start:
        return None
    lock = threading.Lock()
    state = {"ratio": float(start), "at": 0.0}

    def report(out_time_us: int) -> None:
        done_ms = max(0, int(out_time_us)) / 1000.0
        frac = min(1.0, max(0.0, done_ms / float(total_ms)))
        ratio = round(start + (end - start) * frac, 4)
        now = time.monotonic()
        with lock:
            reset = out_time_us <= 0 and state["ratio"] > start
            if not reset and abs(ratio - state["ratio"]) < 0.01 and (now - state["at"]) < 1.0:
                return
            state["ratio"] = ratio
            state["at"] = now
        ctx.progress(ratio, stage)

    return report


def natural_key(text: str) -> tuple[tuple[int, str], ...]:
    """自然序排序 key：连续数字段按数值比，而不是按字符比。

    没有它，「第10讲」会排在「第2讲」前面（'1' < '2'），用户看到的是乱序目录。
    返回的元素统一是 `(数字, 文本)` 二元组，保证不同段之间也能比较。
    """
    parts = re.split(r"(\d+)", str(text or ""))
    return tuple((int(part), "") if part.isdigit() else (0, part.casefold()) for part in parts)


# 删除/归档一次最多处理多少个项目。1000 条以上要用户先缩小筛选——
# 一个 IN (...) 绑一千个参数是 SQLite 的常规上限，再往上没有现实意义。
MAX_BATCH_PROJECTS = 1000

#: `fs.probe_drop` 一次最多收多少条拖入路径（D14 §14.1）。超过就先报 VALIDATION，
#: 让前端提示"分批拖"——后端再摊平下去只会返回一个必然被条目闸截断的清单。
MAX_DROP_PATHS = 5000


# ============================================================ 参数模型
#
# 每个模型只声明"这一个接口需要的字段"。用 BaseModel 而不是手工 if：
# 手工判断会漏掉类型（`limit: "abc"` 会一路传到 SQL 参数里）。


class _ProgressWindow:
    """把一个子阶段的 0–1 比例映射进任务总进度的 [lo, hi] 窗口。

    决策 #8 要求「真实分母」：每个阶段自己知道做完了几块，由它把 done/total 交给
    这里换算成总进度。单调非降是硬要求（任务条只许往前走），所以内部记住最大值，
    任何一次回退都被吃掉；到达 1.0 才写 hi，避免浮点抖动把 100% 提前写出去。
    """

    __slots__ = ("_ctx", "_lo", "_hi", "_top")

    def __init__(self, ctx: JobContext, lo: float, hi: float) -> None:
        self._ctx = ctx
        self._lo = max(0.0, min(1.0, float(lo)))
        self._hi = max(self._lo, min(1.0, float(hi)))
        self._top = -1.0

    def report(self, ratio: float, stage: str = "") -> None:
        value = max(0.0, min(1.0, float(ratio)))
        value = self._lo + (self._hi - self._lo) * value
        if value <= self._top:
            if stage:
                self._ctx.progress(None, stage)
            return
        self._top = value
        self._ctx.progress(value, stage or None)


class EmptyParams(BaseModel):
    pass


class SettingsPutParams(BaseModel):
    values: dict[str, Any] = Field(default_factory=dict)


class SkinParams(BaseModel):
    skin: str


class DesktopPrefsPutParams(BaseModel):
    """app.desktop_prefs.put 的局部补丁；未传的字段保持原值。"""

    model_config = ConfigDict(extra="forbid")

    skin: Literal["studio", "ark", "exhibition", "system"] | None = None
    mica_enabled: bool | None = None
    sound_mode: Literal["all", "background", "muted"] | None = None
    keymap_preset: Literal["premiere", "resolve", "capcut"] | None = None
    custom_keymaps: dict[str, Any] | None = None
    active_layout: str | None = None
    saved_layouts: list[dict[str, Any]] | None = None
    dev_tools_visible: bool | None = None
    language: Literal["zh-CN", "en-US"] | None = None
    auto_check_updates: bool | None = None


class RailParams(BaseModel):
    collapsed: bool


class DiagnosticsParams(BaseModel):
    # 空表示"按默认位置生成"（media_root/diagnostics/…zip）；
    # 给了路径就必须落在媒体/缓存/日志目录里（诊断包里有脱敏配置，别随便落盘）
    path: str = ""
    log_lines: int = 400


class LegacyImportRunParams(BaseModel):
    include_credential: bool = False


class OnboardDoneParams(BaseModel):
    """向导收尾：`skipped=True` 表示用户按了"先跳过"，同样算看过。"""

    skipped: bool = False


class LogTailParams(BaseModel):
    lines: int = 200


#: 左栏「来源」树的非合集分组键。合集走 collection_title 精确匹配，不在这里。
SOURCE_GROUPS = ("local", "unassigned", "other")


class ListParams(BaseModel):
    query: str = ""
    limit: int = 50
    offset: int = 0
    # 空串 = 全部阶段。前端 chips 的"全部"传的就是空串。
    stage: str = ""
    # 排序白名单在 repo.SORTS；title 走自然序（service 层算）。
    sort: str = "created_desc"
    # 归档箱：默认不看归档，勾上才混进来。
    include_archived: bool = False
    # 左栏来源筛选：collection 是合集名（collection_title），group 是
    # local / unassigned / other 之一。两者互斥，空串都表示不过滤。
    collection: str = ""
    group: str = ""


class ArchiveParams(BaseModel):
    ids: list[str] = Field(default_factory=list)
    archived: bool = True


class DeletePreviewParams(BaseModel):
    # 二选一：给了 ids 就按 id；否则按 query/stage/来源现算。
    ids: list[str] = Field(default_factory=list)
    query: str = ""
    stage: str = ""
    collection: str = ""
    group: str = ""


class DeleteManyParams(BaseModel):
    ids: list[str] = Field(default_factory=list)
    query: str = ""
    stage: str = ""
    collection: str = ""
    group: str = ""
    # 必填：调用方必须先看过预览的数字，删除数量对不上就拒绝（防"看着 3 条删了 300 条"）。
    expect_total: int


class IdParams(BaseModel):
    id: str


class RevealParams(BaseModel):
    path: str


class OpenUrlParams(BaseModel):
    url: str


class DemoParams(BaseModel):
    # 只是让 P0-05 的验收可执行：一个能跑、能取消、能重试的假任务。
    seconds: float = 10.0


class BiliAuthStatusParams(BaseModel):
    verify: bool = False


class BiliQrPollParams(BaseModel):
    key: str = Field(min_length=1)


class BiliCookieLoginParams(BaseModel):
    sessdata: str = ""
    bili_jct: str = ""
    dedeuserid: str = ""


class ResolveParams(BaseModel):
    url: str


class DownloadParams(BaseModel):
    url: str = ""
    quality: str = "1080P"
    # 前端解析后可能让用户取消勾选某些分P，所以允许直接把 items 传回来
    items: list[dict[str, Any]] | None = None
    up_name: str = ""
    collection_title: str = ""
    # 空 = 用配置里的默认后端；"bbdown" 只在用户点「用 BBDown 重试」时出现。
    backend: str = ""
    # 新建任务页选了自定义模式时带这两项；都为空就是原来的「只下载」行为。
    mode_id: str = ""
    steps: list[dict[str, Any]] | None = None
    out_dir: str = ""
    # 仅 YouTube 自动字幕场景使用：用户显式允许跳过 Whisper 复用自动字幕。
    use_auto_subtitle: bool = False


class DownloadRetryParams(BaseModel):
    id: str = ""
    backend: str = ""


class NoParams(BaseModel):
    pass


class ImportParams(BaseModel):
    paths: list[str] = Field(default_factory=list)
    recursive: bool = True
    # 同 DownloadParams：选了处理模式就在导入成功后接着跑流水线。
    mode_id: str = ""
    steps: list[dict[str, Any]] | None = None
    out_dir: str = ""


class FsProbeDropParams(BaseModel):
    """拖拽探测（D14 §14.1）：只回答"这些路径里有什么"，不做任何导入决定。

    ``paths`` 允许混合单文件与目录、允许不存在。上限与 ``core.importer.probe_drop``
    的条目闸同量级——一次拖进来超过 5000 条已经超出用户能处理的范围，先报参数错，
    让前端提示"分批拖"，而不是让后端慢慢摊平再返回一个必然被截断的清单。
    """

    paths: list[str] = Field(default_factory=list, max_length=MAX_DROP_PATHS)


class TranscribeStartParams(BaseModel):
    # 允许一次点多个项目。串行由 jobs 的 transcribe 限流保证（显存只有一份），
    # 所以这里不需要再写调度逻辑。
    project_ids: list[str] = Field(default_factory=list)
    model: str = ""
    language: str = ""
    device: str = ""
    compute_type: str = ""
    vad: bool | None = None
    word_timestamps: bool | None = None
    # 空串 = 用配置里的引擎。显式传 "auto" 让 handler 按模型自己定。
    engine: str = ""
    # 这一次的热词。None = 用配置里的；[] = 显式清空。
    # 注意 None 与 [] 的区别必须保住：用户临时关掉热词，不该被配置又补回来。
    hotwords: list[str] | str | None = None
    # 显式强制忽略已有转录缓存，重新执行 ASR（字幕台「重新转录」默认开启）。
    force: bool = False

    @field_validator("language")
    @classmethod
    def _check_language(cls, value: str) -> str:
        # 在这里挡，而不是在 transcribe_start 里：非法语言码一旦进了 jobs 队列，
        # 用户会看到一条 PROCESS_FAILED 的"假失败"。而真正的报错要等到 worker
        # 建 tokenizer 时才出现——那时 VAD 和模型加载的钱已经付掉了。
        return languages.normalize(value)


class ModelParams(BaseModel):
    name: str = ""


class BbdownInstallParams(BaseModel):
    force: bool = False


class RuntimeInstallParams(BaseModel):
    """底座安装。``variant`` 默认 ``auto`` = 带 Vulkan → CPU 的自动降级保险丝。

    ``force`` 是「明知已装也要重装」的显式开关，两个真实场景各缺它不可：

    1. 已装 Vulkan 的用户要**补装 CPU 底座**（``variant="cpu"``）——他要的是
       另一个变体，而「有没有底座」这个问题已经答过「有」；
    2. Vulkan 熔断降级到 CPU 之后，用户更新了驱动、要**重装 Vulkan**
       （``variant="vulkan"``）——熔断让 ``usable["vulkan"]`` 是 False，而
       ``installed["vulkan"]`` 仍是 True，只看后者会永远装不上。

    默认 ``False``：普通「安装」按钮连点两次不该下两遍。
    """

    variant: str = "auto"
    force: bool = False


class RuntimeImportParams(BaseModel):
    """离线导入底座 ``.zip``。``path`` 是用户在本机选的文件。"""

    path: str = ""
    variant: str = "auto"


class ModelImportParams(BaseModel):
    """手动导入单个权重文件。``name="auto"`` 时按 SHA256 反查是哪一份。"""

    path: str = ""
    name: str = "auto"


class LegacyCleanParams(BaseModel):
    """清理旧版语音引擎残留。**``confirmed`` 必为真才真删。**

    这是不可撤销的磁盘删除（faster-whisper / sherpa / Qwen3 那几套旧目录，实测
    加起来可能上 GB）。决策档 D0.3 的 confirmation-first 与 ``publish.do`` 同一个
    形状：默认 False 让「忘了勾」变成一次可恢复的拒绝，而不是已经删掉的文件。
    """

    confirmed: bool = False


class LightProbeParams(BaseModel):
    """轻量总结第一步：只解析，不建任务、不抓字幕。"""

    url: str = ""


class LightPrepareParams(BaseModel):
    """轻量总结第二步：拿到素材并落成一个可总结的项目。

    ``path`` 非空就走本地字幕文件，**不去碰 B站**——用户在未登录或没有字幕时
    仍然能总结，这是这条路存在的意义。``lang`` 留空表示按配置偏好自动选轨。
    """

    url: str = ""
    lang: str = ""
    path: str = ""
    # 仅 YouTube：是否允许直接复用自动字幕（默认 false ⇒ 走 Whisper）。
    use_auto_subtitle: bool = False


class SubtitleGetParams(BaseModel):
    project_id: str = ""


class SubtitleSaveParams(BaseModel):
    project_id: str = ""
    segments: list[dict[str, Any]] = Field(default_factory=list)


class OptimizeParams(BaseModel):
    """P2-04：一次只优化一个项目的字幕。"""

    project_id: str = ""
    # 0 ＝ 跟随当前服务商档位（execution.optimize_batch_size），不在这里替用户钉死。
    batch_size: int = 0
    segment_ids: list[str] = Field(default_factory=list)
    auto_apply: bool | None = None
    # 用户这一次额外附加的语境（人名、术语口径），直接拼进参考块，不写回项目。
    extra_context: str = ""
    # 重跑上一轮：沿用它已经算好的语境词表，省掉一次抽取调用。
    retry_job_id: str = ""


class SplitParams(BaseModel):
    """P2-03：智能断句。一次只处理一个项目的字幕。"""

    project_id: str = ""
    segment_ids: list[str] = Field(default_factory=list)
    # None ＝ 跟随配置 split_allow_no_words；bool 直接生效；str 走 subtitle_split 的解析
    # （estimate/true/1/yes → True，skip/false/0/no → False，其它值报 VALIDATION）。
    allow_no_words: bool | str | None = None


class ApplySplitParams(BaseModel):
    """应用智能断句结果。``accepted_ids`` 为空＝全接受。"""

    project_id: str = ""
    segments: list[dict[str, Any]] = Field(default_factory=list)
    accepted_ids: list[str] = Field(default_factory=list)
    job_id: str = ""


class SplitDismissParams(BaseModel):
    """忽略待应用的智能断句结果。"""

    project_id: str = ""
    job_id: str = ""


class ApplyOptimizeParams(BaseModel):
    """应用优化结果。``accepted_ids`` 为空＝全接受。"""

    project_id: str = ""
    changes: list[dict[str, Any]] = Field(default_factory=list)
    accepted_ids: list[str] = Field(default_factory=list)
    job_id: str = ""
    skip_stale: bool = False


class OptimizeDismissParams(BaseModel):
    """忽略待应用的字幕优化结果。"""

    project_id: str = ""
    job_id: str = ""


class TranslateParams(BaseModel):
    """P2-05：翻译。``target`` 留空/``auto`` 由源语言决定；``segment_ids``＝只重跑这几段；``mode`` 选 standard / reflect。"""

    project_id: str = ""
    target: str = "auto"
    layout: str = ""
    # 0 ＝ 跟随当前服务商档位（execution.translate_batch_size），不在这里替用户钉死。
    batch_size: int = 0
    segment_ids: list[str] = Field(default_factory=list)
    extra_context: str = ""
    mode: str = "standard"


class TranslationParams(BaseModel):
    project_id: str = ""
    target: str = ""


class ApplyTranslationParams(BaseModel):
    """人工确认后落盘。``accepted_ids`` 为空＝全部已确认的译文都写。

    ``overrides`` 是界面里改过的译文（``{段 id: 新译文}``）：方案书 5.5.4 允许
    逐条编辑，编辑必须在落盘前生效，否则"改完再确认"是假的。
    """

    project_id: str = ""
    target: str = ""
    layout: str = ""
    accepted_ids: list[str] = Field(default_factory=list)
    overrides: dict[str, str] = Field(default_factory=dict)


class GlossaryPutParams(BaseModel):
    entries: list[str] = Field(default_factory=list)


class GlossaryCsvParams(BaseModel):
    path: str = ""
    merge: bool = True


class GlossaryExportParams(BaseModel):
    path: str = ""


class SubtitleExportParams(BaseModel):
    """P2-06：字幕导出。

    ``mode``：``none`` 只出字幕文件；``soft`` 软字幕 mux（``mov_text``，样式不保留）；
    ``hard`` 硬字幕烧录（``ass`` 滤镜，样式保留）。

    ``height`` 留 0 ＝ 跟源视频高度；字号按 720P 基准等比缩放（方案书 5.11.2）。
    ``style_id`` 留空 ＝ 配置里的默认样式。

    ``width`` 留 0 ＝ 跟源视频宽度。**折行按它算每行可用宽度**，竖屏源
    （1080×1920）只给高度会让 PlayResX 反推成 3413，字幕就不折了。
    """

    project_id: str = ""
    formats: list[str] = Field(default_factory=lambda: ["srt", "ass", "vtt"])
    mode: str = "none"
    height: int = 0
    width: int = 0
    style_id: str = ""
    language: str = ""
    out_dir: str = ""
    # 导出层去掉句末标点（只作用于导出文本，不写回字幕库）。
    strip_punctuation: bool = False


class SubtitleRevealExportParams(BaseModel):
    """打开字幕/烧录视频导出所在目录。"""

    path: str = ""


class StyleKeyParams(BaseModel):
    id: str = ""


class StyleSaveParams(BaseModel):
    """P3-07：保存一次样式编辑。

    ``id`` 留空 ＝ 新建（自动生成 ``st_`` 前缀 id）；给了 id 就是更新——内置样式
    在 repo 层会被拒（``CONFLICT 内置样式不可修改``），复制请用 ``style.import``
    或前端先改 id。
    """

    id: str = ""
    name: str = ""
    config: dict[str, Any] = Field(default_factory=dict)


class StyleFileParams(BaseModel):
    """导入/导出走文件。``path`` 留空时导出写到 ``media_root/styles/`` 下。"""

    id: str = ""
    path: str = ""


class StyleRenderParams(BaseModel):
    """真实渲染：用 ffmpeg 渲一张 PNG 检查 ASS 实际效果。

    ``config`` 优先于 ``id``——界面上改了没保存也要能试渲染。
    ``project_id`` + ``time_ms`` 给了就抽真实帧与该时刻的真实字幕（Q13）。
    """

    id: str = ""
    config: dict[str, Any] = Field(default_factory=dict)
    text: str = ""
    project_id: str = ""
    time_ms: int = -1


class StyleEffectiveParams(BaseModel):
    """读当前作用域的有效样式。

    ``project_id`` 留空 ＝ 全局（设置页）；给了 ＝ 那个视频（字幕模块）。
    """

    project_id: str = ""


class StyleEffectivePutParams(BaseModel):
    """保存当前作用域的样式。

    ``revision`` 是乐观锁：与当前 revision 不一致就报冲突，防"两个窗口互相覆盖"。
    """

    project_id: str = ""
    config: dict[str, Any] = Field(default_factory=dict)
    base_preset_id: str = ""
    revision: str = ""


class StyleEffectiveResetParams(BaseModel):
    """恢复继承：项目清覆盖（回到全局），全局回到内置 default。"""

    project_id: str = ""


class SummaryStartParams(BaseModel):
    """P2-07：生成一版总结。

    ``role`` 留空 ＝ 用配置里的默认角色（``config.llm.role``）。
    ``danmaku`` 可以带一批弹幕正文；不带就只有字幕——弹幕是"观众反应"，
    缺了不影响正文，只是模型会少一个判断观众情绪的依据。
    ``use_danmaku`` 控制自动弹幕：``None`` 跟随配置 ``collect.danmaku.enabled``，
    ``False`` 显式跳过（本地视频或用户不想付这份开销时的明确选择）。
    """

    project_id: str = ""
    role: str = ""
    danmaku: list[str] = Field(default_factory=list)
    model: str = ""
    use_danmaku: bool | None = None
    # 附加提示词开关（config.llm.extra_prompt 那一份）：None ＝ 跟随配置，
    # False 是**明确的选择**，不能和"没传"混成一种状态。
    extra_prompt: bool | None = None
    # 这一版总结写哪种语言：空串 ＝ 按配置/界面走，非空必须落在 SUMMARY_LANGUAGES 里
    # （在 summary_start 里挡，非法值不许进 jobs 队列——理由写在那一层）。
    summary_language: str = ""


class SummaryGetParams(BaseModel):
    """读总结：``summary_id`` 留空 ＝ 当前版；给了 ＝ 只读查看指定历史版本。"""

    id: str = ""
    summary_id: str = ""


class SummaryRefineParams(BaseModel):
    """按用户的话改一版。``summary_id`` 留空 ＝ 拿最新一版当底稿。"""

    project_id: str = ""
    requirement: str = ""
    role: str = ""
    summary_id: str = ""
    model: str = ""


class SummaryRestoreParams(BaseModel):
    """把旧版恢复成新的一版（不是"回滚"，历史不删）。"""

    project_id: str = ""
    summary_id: str = ""


class SummaryExportParams(BaseModel):
    """D4：把一版总结导出成 Obsidian 笔记包（单集或合集二选一）。

    project_id 与 collection_id 必须且只能给一个；summary_id 留空 = 当前版。
    include_frames 控制要不要带截图；max_frames 在带截图时生效（1–64，
    超出由 Pydantic 直接拒绝）。format 只认文件夹包 / zip 包两种。
    """

    project_id: str = ""
    collection_id: str = ""
    summary_id: str = ""
    include_frames: bool = True
    max_frames: int = Field(
        default=note_export.DEFAULT_FRAME_COUNT,
        ge=1,
        le=note_export.MAX_EXPORT_FRAMES,
    )
    format: Literal["folder", "zip"] = "folder"
    out_dir: str = ""


class PublishRegenerateParams(BaseModel):
    id: str
    part: str = "all"  # all | summary | title


class PublishPreviewParams(BaseModel):
    """预览一份发布草稿（不落库）。

    ``summary_id`` 为空时取这个项目**最新**的一版总结——"我刚出的那版"是最常见的意图，
    让界面每次先查一遍版本列表只为了拿 id，等于多一次往返还容易拿错版。
    """

    project_id: str
    summary_id: str = ""
    # 勾了"我已阅读并确认"之后要重新算一遍门禁：确认本身是内容关的输入
    confirmed: bool = False


class PublishGetParams(BaseModel):
    """读一份草稿。

    带上 ``confirmed`` 是为了让界面勾完确认框能自己把门禁刷新成"全绿"，
    不用等到点发布才发现少一步。
    """

    id: str
    confirmed: bool = False


class PublishDoParams(BaseModel):
    """发布这篇笔记。

    ``confirmed`` 必为真才会发出去——这是"不可撤销动作"的闸门，
    默认 False 让"忘了勾"变成一次可恢复的拒绝，而不是一条已经发出去的笔记。
    """

    id: str
    confirmed: bool = False


class PublishWithdrawParams(BaseModel):
    id: str


class PublishRecordsParams(BaseModel):
    limit: int = 50


class PublishResolveVideoParams(BaseModel):
    """发布卡集成栏只读解析：接受 BV 号、av 号、纯数字 aid、视频链接、b23.tv 短链或分享口令。"""

    video: str = ""


class PublishNoteParams(BaseModel):
    """保存草稿。

    ``note_pk`` 是本地行 id（``draft_xxx``）；给了就更新那一行，不给就按项目找。
    标题/摘要/正文都可为空串——空表示"用总结重新生成"，不是"清空"，
    因为清空一个必填字段只可能发生在用户手滑的时候。
    """

    project_id: str
    note_pk: str = ""
    summary_id: str = ""
    title: str = ""
    summary: str = ""
    content: str = ""
    # 集成输入栏统一传 video（支持 BV / av / 纯数字 / 视频链接 / 短链 / 分享口令）；
    # bvid 与 aid 保留以兼容既有调用方与历史测试；空串表示不改动。
    video: str = ""
    bvid: str = ""
    aid: str = ""


class PublishListParams(BaseModel):
    project_id: str = ""


class CollectionOverviewParams(BaseModel):
    """P2-08：给一个合集出总览。

    ``collection`` 是**合集名**（``wb_project.collection_title``），不是 id——
    库里 ``wb_collection`` 直到第一次出总览才建行，让界面先拿 id 会多一次往返。
    """

    collection: str = ""
    role: str = ""
    extra: str = ""
    model: str = ""


class ClipAnalyzeParams(BaseModel):
    project_id: str = ""
    kinds: list[str] = []
    #: None = 未指定，回退配置 clip.candidate_count；正数才显式覆盖。
    count: int | None = None
    #: P6-01：要不要走画面精析。None = 看配置（配了 vision 模型就开）。
    refine: bool | None = None
    #: 处理模式流水线调用时为 True：库里没有内容总结就硬性阻断，不许裸挑。
    require_summary: bool = False
    #: "" | "auto" | "single" | "chunked"；空串等同 auto。
    mode: str = ""
    #: "chapters"（只分章）| "full"（分章 + 章内高光）。
    stage: str = "full"
    #: 一键全片分析时是否顺带做章内三档去水（仅 stage="full" 生效）。
    compact: bool = False
    #: "" | "light" | "standard" | "aggressive"；空串回退配置 clip.compact_level。
    compact_level: str = ""
    #: "" | "compact" | "long" | "natural"；空串回退配置 clip.chapter_granularity。
    chapter_granularity: str = ""


class ClipChapterMergeParams(BaseModel):
    project_id: str = ""
    #: 要合并的小节 id 列表，至少 2 条、同项目、都是 segment。
    section_ids: list[str] = []
    #: 留空时按首末小节标题自动生成。
    title: str = ""


class ClipHighlightsParams(BaseModel):
    candidate_id: str = ""
    count: int = 3
    refine: bool | None = None


class ClipCompactParams(BaseModel):
    candidate_id: str = ""
    level: str = ""
    min_keep_ms: int | None = None
    min_cut_gap_ms: int | None = None


class ClipCompactRestoreParams(BaseModel):
    candidate_id: str = ""


class ClipTopicCompileParams(BaseModel):
    project_id: str = ""
    topic: str = ""
    max_duration_sec: int = 600
    chapter_ids: list[str] | None = None


class ClipRefineParams(BaseModel):
    candidate_id: str = ""


class ClipDeleteParams(BaseModel):
    id: str = ""
    #: False（默认）只删当前节点、直接子上浮；True 级联删未锁定后代，锁定子节点保留上浮。
    cascade: bool = False


class ClipUpdateParams(BaseModel):
    id: str = ""
    start_ms: int | None = None
    end_ms: int | None = None
    title: str | None = None
    score: int | None = None
    status: str = ""
    # P3-04：对齐到帧栅格。留空=用户写的毫秒原样存（手动精确编辑的场景）
    align: str = ""
    # 多段子区间；给了就以它为准（自动同步外包络 start_ms/end_ms）。
    ranges: list[dict[str, Any]] | None = None
    # 挂靠章节：不传/None 不改；"" 清空为 None；非空须指向同项目的 segment。
    parent_id: str | None = None
    # 画面副标题（Q8）：不传/None 不改；"" 明确清空；非空写入 notes.subtitle。
    subtitle: str | None = None


class ClipCopyParams(BaseModel):
    candidate_id: str
    regenerate: bool = False


class ClipCopySaveParams(BaseModel):
    candidate_id: str
    title: str = ""
    description: str = ""
    tags: list[str] = []


class ClipCoverParams(BaseModel):
    candidate_id: str
    at_ms: int = -1


class ClipCoverFramesParams(BaseModel):
    candidate_id: str
    count: int = 4


class ClipCoverUploadParams(BaseModel):
    candidate_id: str
    path: str


class ClipCreateParams(BaseModel):
    project_id: str = ""
    kind: str = "highlight"
    start_ms: int = 0
    end_ms: int = 0
    title: str = ""
    align: str = ""
    # 画面副标题（Q8）：章节标题卡上的第二行，落 notes.subtitle
    subtitle: str = ""


class ClipExportParams(BaseModel):
    project_id: str = ""
    candidate_id: str = ""
    mode: str = "precise"
    subtitle_mode: str = "none"
    aspect: str = "16x9"
    vertical_mode: str = "center"
    crop_x: float = 0.5
    style_id: str = ""
    # P6-03：-1 / None 是「按配置来」的哨兵，前端不传就走 clip.* 的默认值
    bgm: str = ""
    bgm_volume: float = -1
    bgm_duck: bool | None = None
    fade_ms: int = -1
    # ---- Phase 2 Q8：章节 HUD / 响度均衡 / 章节元数据
    #
    # 三件事都只能走 precise：HUD 要叠滤镜、loudnorm 要重采样、章节元数据要
    # 重新封装容器。fast 模式是 `-c copy`，这三样一样都做不了，所以下面
    # `hud_enabled or loudnorm or write_chapters` 会强制降级到 precise。
    hud_enabled: bool = False
    hud_mode: str = "chapter_card"
    hud_style: str = "dark"
    hud_position: str = "top_left"
    hud_duration_sec: float = 5.0
    loudnorm: bool = False
    write_chapters: bool = False
    strip_punctuation: bool = False
    output_name: str = ""
    out_dir: str = ""


class ClipExportMergedParams(BaseModel):
    """Q8：把多个切片/章节**合并成一条成片**导出。

    与 `clip.export.batch` 的区别：batch 是「N 条候选 → N 个文件」，这里是
    「N 条候选 → 1 个文件」。后者才是「把整期录播拼成一集」的用法。
    """

    project_id: str = ""
    #: 要合并的候选 id，按给定顺序拼接；空则取当前项目的全部 segment
    candidate_ids: list[str] | None = None
    mode: str = "precise"
    subtitle_mode: str = "none"
    aspect: str = "16x9"
    vertical_mode: str = "center"
    crop_x: float = 0.5
    style_id: str = ""
    bgm: str = ""
    bgm_volume: float = -1
    bgm_duck: bool | None = None
    fade_ms: int = -1
    hud_enabled: bool = False
    hud_mode: str = "chapter_card"
    hud_style: str = "dark"
    hud_position: str = "top_left"
    hud_duration_sec: float = 5.0
    loudnorm: bool = False
    write_chapters: bool = False
    strip_punctuation: bool = False
    output_name: str = ""
    out_dir: str = ""


class ClipChaptersTextParams(BaseModel):
    """只读：把章节渲成 B 站简介可直接粘贴的纯文本。

    三种范围，优先级从高到低：

    1. candidate_ids 非空 → 按勾选合并范围算（与 clip.export.merged 同口径）；
    2. candidate_id 非空 → 按单候选算；
    3. 只给 project_id → 按全片算（顶层章节；没有层级就按时间去重排）。
    """

    project_id: str = ""
    candidate_id: str = ""
    candidate_ids: list[str] | None = None


class ClipChaptersCompactParams(BaseModel):
    """一键合并相邻短章至 B 站章节上限（默认 ≤10）。"""

    project_id: str = ""
    candidate_id: str = ""
    candidate_ids: list[str] | None = None
    max_count: int = chapters_export.BILIBILI_CHAPTER_MAX_COUNT


class ClipVisualLayoutParams(BaseModel):
    """整片级版式与遮挡感知：抽 3 帧识别水印/原生字幕并缓存。"""

    project_id: str = ""
    force: bool = False


class ClipHudPreviewParams(BaseModel):
    """只读：渲一张章节卡 PNG 看效果，不导出成片。"""

    project_id: str = ""
    candidate_id: str = ""
    index: int = 1
    title: str = ""
    subtitle: str = ""
    hud_mode: str = "chapter_card"
    hud_style: str = "dark"
    hud_position: str = "top_left"
    aspect: str = "16x9"


class ClipFocusParams(BaseModel):
    project_id: str = ""


class ClipDeliverParams(BaseModel):
    """P6-04：把一段或多段切片交给别的软件（5 通道 NLE / 旧剪映草稿 / 降级包）。"""

    project_id: str = ""
    candidate_id: str = ""
    channel: str = "jianying"
    # 剪映：直接放进剪映的草稿箱（检测到才生效），否则放项目 export/ 下
    place_in_app: bool = False
    # Phase 1 S1：多选交付（additive，旧前端不传时保持单段行为）
    candidate_ids: list[str] | None = None
    order_mode: str = "timeline"


class NleInfoParams(BaseModel):
    pass


class ClipFocusAnalyzeParams(ClipFocusParams):
    # P6-02：None = 跟随配置 clip.follow_enhance；false = 显式回退 P3-06 的基础跟随
    enhance: bool | None = None
    # 想跟哪个主体（sub_a/sub_b…），空 = 用打分最高的那个
    subject: str = ""


class ClipFocusSubjectParams(BaseModel):
    project_id: str = ""
    subject: str = ""


class ClipFocusSaveParams(BaseModel):
    project_id: str = ""
    focus: list[dict] = []
    clear: bool = False


class ClipExportsParams(BaseModel):
    project_id: str = ""


class ClipExportBatchParams(BaseModel):
    project_id: str = ""
    candidate_ids: list[str] = []
    mode: str = "precise"
    subtitle_mode: str = "none"
    aspect: str = "16x9"
    vertical_mode: str = "center"
    crop_x: float = 0.5
    style_id: str = ""
    skip_exported: bool = False
    bgm: str = ""
    bgm_volume: float = -1
    bgm_duck: bool | None = None
    fade_ms: int = -1
    # 与 ClipExportParams 同形：批量导出不该是「少几个功能」的降级入口。
    hud_enabled: bool = False
    hud_mode: str = "chapter_card"
    hud_style: str = "dark"
    hud_position: str = "top_left"
    hud_duration_sec: float = 5.0
    loudnorm: bool = False
    write_chapters: bool = False
    strip_punctuation: bool = False
    out_dir: str = ""


class MergeSourcesParams(BaseModel):
    """合并来源：``project_id`` 空表示全库都列（跨项目拼片是常态）。"""

    project_id: str = ""
    query: str = ""


class MergePreflightParams(BaseModel):
    """预检入参。``width/height/fps`` 为 0 表示跟随第一个文件。"""

    paths: list[str] = []
    width: int = 0
    height: int = 0
    fps: float = 0.0


class MergeStartParams(BaseModel):
    """合并入参。``out_dir``/``out_name`` 留空就按预检给的默认值。

    ``mode=auto`` 按预检规格是否一致自动选择 ``quick`` 或 ``precise``；
    ``quick`` 走 `-c copy`（不重编码，秒级完成）；``precise`` 走精确重编码。
    """

    paths: list[str] = []
    mode: str = "quick"
    out_dir: str = ""
    out_name: str = ""
    width: int = 0
    height: int = 0
    fps: float = 0.0


class MergeRevealOutputParams(BaseModel):
    """打开某次合并的成片目录。

    **只收 merge_id，不收路径。** 授权来源是库里的 `wb_merge.output_path`，
    不是页面递上来的字符串——否则这个接口就成了「打开任意目录」的原语。
    """

    merge_id: str = ""


class TaskModeSelectParams(BaseModel):
    mode_id: str = ""


class TaskModeSaveParams(BaseModel):
    """保存自定义模式。`id` 为空 = 新建；非空 = 覆盖那条自定义模式。"""

    id: str = ""
    name: str = ""
    steps: list[dict[str, Any]] | None = None


class TaskModeDeleteParams(BaseModel):
    id: str = ""


class ClipExportPresetSaveParams(BaseModel):
    """保存自定义导出规格预设。id 为空 = 新建；非空 = 覆盖那条自定义预设。"""

    id: str = ""
    name: str = ""
    desc: str = ""
    config: dict[str, Any] | None = None


class ClipExportPresetDeleteParams(BaseModel):
    id: str = ""


class TaskModeCancelMergeParams(BaseModel):
    pending_id: str = ""


class TaskModeRunProjectsParams(BaseModel):
    project_ids: list[str] = Field(default_factory=list)
    mode_id: str = ""
    steps: list[dict[str, Any]] | None = None
    out_dir: str = ""
    force_rerun: bool = False


class TaskModeConfirmReviewParams(BaseModel):
    review_id: str = ""
    candidate_ids: list[str] = Field(default_factory=list)


class TaskModeCancelReviewParams(BaseModel):
    review_id: str = ""


class TaskModeConfirmMergeParams(BaseModel):
    """用户点「确认合并」。

    「合并片段」排在模式第一步时前端手里还没有待确认记录，这时直接传
    `paths` + `post_steps` 起一条；队列里的记录只传 `pending_id` 即可。
    """

    pending_id: str = ""
    paths: list[str] = Field(default_factory=list)
    mode: str = ""
    title: str = ""
    post_steps: list[dict[str, Any]] | None = None
    out_dir: str = ""


class PeaksParams(BaseModel):
    project_id: str = ""
    refresh: bool = False


class SubtitleOpParams(BaseModel):
    """一次编辑。``op`` 决定其余字段怎么解释，具体见 ``subtitle_op`` 的注释。"""

    project_id: str = ""
    op: str = ""
    segment_id: str = ""
    segment_ids: list[str] = Field(default_factory=list)
    at_ms: int = 0
    offset_ms: int = 0
    pattern: str = ""
    replacement: str = ""
    text: str = ""
    regex: bool = False
    case_sensitive: bool = True
    segment: dict[str, Any] = Field(default_factory=dict)


# ============================================================ 服务


def _llm_code(exc: Exception) -> str:
    """把 ChatError 的码尽量原样交给界面。

    只折成 ``LLM_ERROR`` 会把「还没配」「被网关拦」「只出了思考」三种完全不同的
    处置方式揉成一句「模型调用失败」。未登记的码仍回落 ``LLM_ERROR``。

    ``infra/llm.py`` 的 ``_error_for`` 早就按 HTTP 状态分好类了 —— 401 是
    ``LLM_AUTH``、400/404/422 是 ``LLM_BAD_REQUEST``、超时是 ``LLM_TIMEOUT``、
    连不上是 ``NETWORK``，这四个码在 ``app/errors.py`` 里都已在册且各有中文标签。
    不放进 keep 等于把已经分好的类在出口处又揉回一句：界面拿不到码，就只能对
    「key 填错了」和「模型名写错了」显示同一行字，用户没有任何下一步可走。
    ``LLM_RATE_LIMIT`` / ``LLM_UPSTREAM`` / ``LLM_FAILED`` 等仍留在外面，
    它们对用户的可行动性还没定，别顺手一起放开。
    """
    code = str(getattr(exc, "code", "") or "")
    keep = {
        "LLM_NOT_CONFIGURED",
        "LLM_FORBIDDEN",
        "LLM_EMPTY",
        "LLM_AUTH",
        "LLM_BAD_REQUEST",
        "LLM_TIMEOUT",
        "NETWORK",
    }
    if code in keep and code in ERROR_CODES:
        return code
    return "LLM_ERROR"


def _reject_dotted(values: dict[str, Any], prefix: str = "") -> None:
    """挡掉「用点号路径提交设置」这种半对不的做法。

    前端 `buildPatch()` 生成的是嵌套对象；但手搓脚本很容易写成
    `{"llm.timeout_seconds": 900}`——那种键在任何 section 里都找不到，
    `apply()` 会一路静默略过，接口还回 ok=true，人就会以为改成功了。
    这里直接判参数不合法，把话说在明处。
    """
    for key, value in (values or {}).items():
        name = str(key)
        where = prefix + name
        if "." in name:
            raise WBError(
                "VALIDATION",
                f"设置项名字不对：{where}",
                '用嵌套对象提交，例如 {"llm": {"timeout_seconds": 900}}',
            )
        if isinstance(value, dict):
            _reject_dotted(value, where + ".")


def roles_payload(cfg: WorkbenchConfig) -> dict[str, Any]:
    """角色名单载荷 —— `summary.roles` 的唯一计算处，只需要配置，不需要数据库。

    为什么提成模块级函数而不是留在方法里：`video_workbench/cli.py` 的 `roles` 与
    打包版的 `--roles` 都是**纯读出口**，而 `WorkbenchService.__init__` 会
    `setup_logging`（建 `logs/`）、`open_and_migrate`（建库并落 `workbench.db.bak-*`）、
    连带写出 `workbench.json`。一条"看看有哪些角色"的命令在用户盘上留下四个文件，
    这个代价和它做的事不成比例 —— 2026-11-04 实测（`Temp/wb_t34/repro.py`）：一次
    `roles --config` 造成 6 项变化。所以把计算收在这里，装配留给真正要干活的入口
    （`--check` / `info` 这类体检本来就必须验"配置写得进去、目录可写"，它们照旧装配，
    别跟着改，否则体检就成了 no-op）。

    **这不是第二份真源**：`WorkbenchService.summary_roles()` 只是 `return roles_payload(self.cfg)`
    一层委托，设置页、RPC、CLI、打包自检走的都是同一条链；判定规则本身仍然只在
    `core/summarizer.resolve_role` / `configured_role_issue`，这里一个都不自己算。

    默认值也走角色取值的唯一去处（`resolve_role`）：配置文件里写着退役角色时，前端不能
    默认选中一个「一提交就被拒」的项——用户没做错任何事，界面先骗他一次。这里连「配置把
    角色名拼错了」也不能报错：这一页的作用正是让用户改配置，报了错他就没有改的地方了。
    """
    try:
        picked_default, _ = summarizer.resolve_role("", cfg.llm.role)
    except WBError:
        picked_default = summarizer.DEFAULT_ROLE
    # 配置里那个值到底能不能直接用，也问同一个 owner（不建第二条判定链）：
    # 能用时两个字段都是空，界面就不显示任何东西。
    dirty, hint = summarizer.configured_role_issue(cfg.llm.role)
    if not dirty:
        hint_code = ""
        hint_params: dict[str, Any] = {}
    elif dirty in summarizer.RETIRED_ROLES:
        hint_code = "summary.role.retired_fallback"
        hint_params = {"configured": dirty, "fallback": picked_default}
    else:
        hint_code = "summary.role.unknown_fallback"
        hint_params = {"configured": dirty, "fallback": picked_default}
    return {
        "roles": summarizer.roles_view(),
        "default": picked_default,
        "configured_unrecognized": dirty,
        "configured_hint": hint,
        "configured_hint_code": hint_code,
        "configured_hint_params": hint_params,
        # 退役名单：前端靠它把「这个角色被撤了」和「这个 key 我压根不认识」
        # 分成两句话（换角色 vs 改配置）。名单只有一个出处——权威层的
        # RETIRED_ROLES，界面不许自己写死 "standard"，否则下次退役就得改前端。
        "retired": sorted(summarizer.RETIRED_ROLES),
        # 同一批 key 的**中文显示名**（`{"key","display"}`），owner 是权威层 `role_label()`：
        # 命令行以前直接打裸 key，界面打「学术分析（已停用）」，同一个事实两个说法。
        # 为什么不改上面那个 `retired` 的形状：前端 `roleText()` 用 `indexOf(key)` 判退役，
        # 换成对象数组会恒判"不认识"，把历史行显示成「未知角色」。两个字段同源于
        # RETIRED_ROLES，不是第二份真源（细节见 core/summarizer.retired_row_labels 的注释）。
        "retired_labels": summarizer.retired_row_labels(),
        # 附加提示词开关的当前值。前端不自己数、不自己猜默认：这一栏和「默认角色」
        # 一样，唯一出处是后端配置（cfg.llm.extra_prompt，默认关）。
        "extra_prompt": bool(getattr(cfg.llm, "extra_prompt", False)),
    }


class ProjectIdParams(BaseModel):
    """按项目定位的只读/轻写口（`media.proxy.*`）。

    `project_id` 留默认空串而不是必填：缺参数要走 `VALIDATION` 的中文文案
    （「缺少 project_id」），而不是 pydantic 的英文字段错误——界面 toast 直接显示后者很难看。
    """

    project_id: str = ""


class ProxyEnsureParams(BaseModel):
    """`media.proxy.ensure`。`force` 为真时忽略「这个编码不需要代理」的判定，无条件建。"""

    project_id: str = ""
    force: bool = False


class RecoverySaveParams(BaseModel):
    """`workspace.recovery.save`。`snapshot` 是界面自己的会话状态，后端不解释它的键。"""

    dirty: bool = False
    snapshot: dict[str, Any] | None = None


class ExportEnqueueParams(BaseModel):
    """`export.queue.enqueue`。逐条校验放在方法里，为了报出「第 N 条缺什么」。"""

    items: list[dict[str, Any]] = Field(default_factory=list)


class ExportControlParams(BaseModel):
    """`export.queue.control`。`id` 在 `clear_done` 时可以不填（它清全部已完成）。"""

    id: str = ""
    action: str = ""


class ExportRetrySoftwareParams(BaseModel):
    """`export.queue.retry_software`。`apply_all_pending`为真时按批扫全部失败项。"""

    id: str = ""
    apply_all_pending: bool = False


class ExportChangeOutputParams(BaseModel):
    """`export.queue.change_output`。换输出目录时由后端复用原条目的内部执行字段。"""

    item_id: str = ""
    output_path: str = ""


class WorkbenchService:
    def __init__(
        self,
        config_path: str | None = None,
        picker: Callable[[str], str | None] | None = None,
    ) -> None:
        self.started_at = time.time()
        # picker 由桌面层注入（需要 webview 窗口句柄才能弹系统对话框）。
        # 调试模式下为 None，相关接口直接报 UNSUPPORTED。
        self.picker = picker
        # 用户从系统对话框亲手选过的目录（进程内）。merge.start 接受「允许根之外」
        # 的输出目录只有这一条通道：选过才算数，页面递一个字符串过来不算。
        # 只活在内存里——重启即清，与「重启恢复默认」的产品决策一致。
        self._picked_dirs: list[str] = []
        self._cookie_file: str | None = None

        self.cfg = WorkbenchConfig.load(config_path)
        # 日志要在打开数据库之前就位：迁移失败正是最需要日志的时候
        # 用 cfg.cache_root（已展开的 property），不是 cfg.storage.cache_root——
        # 后者是原始字符串，`%APPDATA%` 没展开会把日志写进当前工作目录下的
        # 字面 `%APPDATA%` 文件夹（P5-07 验收时被抓到）。
        self.logs = log_mod.setup_logging(
            log_mod.log_dir_for(self.cfg.cache_root),
            session_tag=f"version={__version__} skin={self.cfg.ui.skin}",
        )
        self.logger = log_mod.get_logger("service")
        self.logger.info("配置 %s / 数据库 %s", self.cfg.source_path or "(默认)", self.cfg.db_path)
        # 搬家发生过就要在日志里留一句：用户第一次启动会发现「生效的配置不是我打开过
        # 的那份文件」，没有这行日志就只能靠猜。只报路径与「仅 storage 三路径重定、
        # 其余值未改」这件事，不打印任何配置内容 —— 这一份里可能有密钥。
        if getattr(self.cfg, "migrated_from", None):
            self.logger.info(
                "首次启动：配置已从旧家 %s 搬到新家 %s"
                "（逐字段原样搬运；仅 storage 的库/密钥/缓存路径按新家位置重定，其余值未改）；"
                "旧家是 bili-scribe 的文件，此后只读、不再被写入",
                self.cfg.migrated_from,
                self.cfg.source_path,
            )
        # 配置文件里有 bili-scribe 不认识的键：只报，不修（`config.load()` 里那段注释写了
        # 为什么不修——一次纯读查询就重写用户的配置文件，用户手里连原本那份都没了）。
        # 这里是有日志的现场，所以把那句话从"读盘时静默改文件"换成"启动时打一行"。
        # 仍然**只报键名、不报值**：那些键里可能有 api_key。
        if getattr(self.cfg, "foreign_keys", None):
            self.logger.warning(
                "生效配置 %s 里有 %d 个 bili-scribe 不认识的键：%s —— WB 不替你删、"
                "也不会自己重写这份配置；要清掉请在设置页保存一次（保存是显式动作）",
                self.cfg.source_path,
                len(self.cfg.foreign_keys),
                ", ".join(str(k) for k in self.cfg.foreign_keys),
            )
        log_mod.prune(self.logs["dir"], keep_days=30)
        self.conn = open_and_migrate(self.cfg.db_path)
        self.repo = Repo(self.conn)
        # 预读笔记的磁盘缓存（按素材内容寻址，跨任务、跨进程复用）。
        # 目录是 `cfg.notes_dir`——以前只是算得出来、没有任何代码往里写，现在接上了：
        # 一次长素材预读占一次总结输入的 38%（bs 实测 4 小时视频 32,663 tokens），
        # 同一条视频重开一个任务或反复「再改一版」时，这一整段应该一分不花。
        # 缓存坏了不影响正确性：读不出就按未命中重跑，写失败只记日志（见 infra/notecache.py）。
        self.notes = NoteCache(
            self.cfg.notes_dir,
            logger=lambda message: self.logger.info("预读缓存 %s", message),
        )
        # 字幕 AI 三件套（断句/优化/翻译）共用的磁盘缓存：按模型+提示词+载荷寻址，
        # 同一条字幕反复重跑或换任务重开时不再重复烧调用。放在 cache_root 下，
        # 隔离夹具能把它关进临时目录；缓存坏了只等于未命中（见 infra/subtitle_cache.py）。
        self.subtitle_cache = SubtitleCache(
            Path(str(self.cfg.cache_root)),
            ttl_days=int(getattr(self.cfg.subtitle, "cache_ttl_days", 7) or 7),
            enabled=bool(getattr(self.cfg.subtitle, "cache_enabled", True)),
        )
        self._sync_subtitle_cache()
        self.events = EventBus()
        # 发布是全应用唯一不可撤销的动作，而且 pywebview 每个 js_api 调用一个线程：
        # 两次并发点「发布」会各自读到 status=draft、各自 POST 一次。这里用非阻塞锁
        # 把 check-then-act 串起来，第二个请求直接拿到 CONFLICT（D2）。
        self._publish_lock = threading.Lock()

        limits = {
            # 下载可并行：网络 IO，互不争用。上限取配置值。
            "download": max(1, int(self.cfg.download.concurrency)),
            # 转录必须串行：显存只有一份，两路同时跑只会互相拖慢甚至 OOM。
            "transcribe": 1,
            "subtitle": 1,
            "clip.export": 2,
            # 文案是纯网络等待，跟总结同一类，可以并行
            "clip.copy": 3,
            # 软/硬字幕导出走 ffmpeg 重编码，两个一起跑会互相抢 CPU 且看不出慢在哪。
            "video.export": 1,
            # 总结走外部模型、纯网络等待，可以并行；但上限压到 3——
            # 再多只会让同一家服务一起被限流，用户的等待时间反而更长。
            "summary.run": 3,
            "summary.collection": 1,
            # 生成候选是纯网络等待，和总结同池（3 路），再多会一起被限流。
            "clip.analyze": 3,
            "clip.highlights": 3,
            "clip.compact": 3,
            "clip.topic.compile": 3,
            "clip.refine": 3,
            "merge": 1,
            "publish": 1,
            "dev.demo": 1,
        }
        self.jobs = JobManager(
            self.repo,
            self.events,
            limits=limits,
            # 重型任务全局互斥：合并 / 转录 / 成片导出同时跑会把显存和 CPU 一起打满。
            # 轻任务不在此列，仍按各自的 limits 走。
            pool_limits={"heavy": heavy_concurrency()},
            # 每个任务的临时目录由 JobManager 在收尾时删：handler 里漏一个 finally
            # 就会在用户盘上留一堆中间文件，清理不该靠每个 handler 自己记得。
            tmp_root=Path(self.cfg.cache_root) / "tmp",
            # 任务日志同时落盘（界面抽屉关掉之后还得留得住）
            logger=log_mod.log_line,
        )
        self._export_output_lock = threading.Lock()
        self._export_reserved_outputs: set[str] = set()
        self.jobs.add_finish_listener(self._on_job_finished_release_outputs)
        self.jobs.register("dev.demo", self._demo_job)
        # 上次崩/被杀留下的临时目录在这里清掉（`JobManager` 已把残留任务标失败，
        # 所以此刻 cache/tmp 里的一切都是垃圾）
        self.tmp_swept = self._sweep_tmp()
        # 服务端抽帧的磁盘缓存也在开机时清一次：正常路径的本地腿自己收尾，但服务端腿
        # 的缓存要跨任务复用，不能任务结束就删（并发采集会互删）。frames_days <= 0
        # 表示不自动清理，语义与配置 retention 的文案一致。
        self.frames_swept = frames_core.purge_stale_frames(
            Path(str(self.cfg.cache_root)) / "frames",
            int(getattr(self.cfg.storage.retention, "frames_days", 0) or 0),
        )
        # 重启恢复：任务标 interrupted、合并记录收尾、项目阶段按产物回退。
        # 放在这里而不是后台线程里跑——它是"打开窗口"的一部分，
        # 界面第一眼看到的阶段必须是收敛后的结果。
        self.recovery = recovery_core.recover(
            self.repo, jobs=getattr(self.jobs, "interrupted", None)
        )

        # 真实业务：单集下载 + 批量下载。并发由 limits 里的 semaphore 控制，
        # batch 只派活，所以它自己的 limit=1 不影响子项并行度。
        self._gateway = default_gateway(self.cfg.db_path, self.cfg.key_path)
        self._resolver = resolver_mod.Resolver(self._gateway)
        self.jobs.register(
            CHILD_TYPE,
            make_download_handler(
                repo=self.repo,
                media_root=self.cfg.media_root,
                cookie_provider=self._cookies,
                prober=self._probe,
                thumbs=self._thumb,
                backend=str(self.cfg.download.backend or "ytdlp"),
                bbdown_path=str(self.cfg.download.bbdown_path or ""),
                bbdown_args=str(self.cfg.download.bbdown_args or ""),
                youtube_cookies_file=str(self.cfg.download.youtube_cookies_file or ""),
                proxy=str(self.cfg.download.proxy or ""),
                download_settings=lambda: self.cfg.download,
                youtube_subtitle_fetcher=self._fetch_youtube_subtitles,
                quality_prober=self._probe_bili_quality,
                proxy_cleaner=self._clean_bili_overwrite_proxy,
                bili_subtitle_fetcher=self._fetch_bili_subtitles,
                # 配置里的 download.yt_dlp_path 原样透传（不是解析好的 exe）：
                # handler 里两个名字不是同义词，只有原始值才会走 expanduser/expandvars，
                # 填错的路径也才能带着「你填的那格有问题」失败，而不是静默回落到 PATH。
                yt_dlp_path=str(self.cfg.download.yt_dlp_path or ""),
                # storage.ffmpeg_dir 也原样透传，且必须是 lambda 不是快照：设置页改了
                # FFmpeg 目录不该要求重启应用（与上一行的 download_settings 同构）。
                # 只有这一格时 yt-dlp 才拿得到 --ffmpeg-location，否则合并音视频流会失败，
                # 而设置页/诊断里 ffmpeg 却显示「找到了」——那种自相矛盾最难排查。
                ffmpeg_dir=lambda: str(self.cfg.ffmpeg_dir or ""),
                managed_dir=self._data_dir(),
            ),
            limit=max(1, int(self.cfg.download.concurrency)),
        )
        self.jobs.register(BATCH_TYPE, make_batch_handler(manager=self.jobs), limit=1)

        # 转录：CrispASR 跑在独立子进程里（见 workers/asr_worker.py 顶部三条理由）。
        # 父进程只做编排、进度映射和入库。
        self._ffmpeg = FFmpeg(prefer_dir=self.cfg.ffmpeg_dir)
        self.jobs.register(
            "transcribe",
            make_transcribe_handler(
                repo=self.repo,
                # **必须是 lambda 不是快照。** 这里在 ``__init__`` 里注册 job handler，
                # 而用户在设置页改「默认模型 / 引擎 / 热词」时 ``app.settings.put`` 会把
                # ``self.cfg.transcribe`` **换成新对象**。传死快照的后果：不重启应用时，
                # 弹窗选「跟随全局」（``payload.model == ""``）仍跑启动时那个旧模型——
                # 用户改完设置、点转录、发现用的还是旧配置，且没有任何提示说该重启。
                # 与上一行 ``ffmpeg_dir=lambda: ...`` 完全同构。
                models_root=lambda: self.cfg.models_root,
                cfg=lambda: self.cfg.transcribe,
                subtitle_cfg=lambda: self.cfg.subtitle,
                ff=self._ffmpeg,
            ),
            limit=1,
            pool="heavy",
        )
        self.jobs.register("model.download", self._model_download_job, limit=1)
        # CUDA 运行库要下 500–700 MB 并写 models_root/cuda，放重型池串行。
        self.jobs.register("cuda.install", self._cuda_install_job, limit=1, pool="heavy")
        # 底座安装是重任务（要下 36.4 MB 再解压、探活），与 CUDA 那条同一个池。
        self.jobs.register("runtime.install", self._runtime_install_job, limit=1, pool="heavy")
        self.jobs.register("bbdown.install", self._bbdown_install_job, limit=1)
        # 断句要打外部 LLM（长字幕分块并发），同样进队列；与优化/翻译共用字幕池串行。
        self.jobs.register("subtitle.split", self._split_job, limit=1)
        # 字幕优化要走外部 LLM，一次几分钟是常态，所以也进任务队列而不是堵 RPC。
        self.jobs.register("subtitle.optimize", self._optimize_job, limit=1)
        # 翻译和优化同池串行：两个都要打同一家模型服务，并行只会一起被限流。
        self.jobs.register("subtitle.translate", self._translate_job, limit=1)
        # 软/硬字幕都要过一遍 ffmpeg（硬字幕是全片重编码），按 RPC 同步跑会把界面卡死。
        self.jobs.register("video.export", self._export_job, limit=1, pool="heavy")
        self.jobs.register("summary.run", self._summary_job, limit=3)
        self.jobs.register("summary.collection", self._collection_job, limit=1)
        self.jobs.register("clip.analyze", self._analyze_job, limit=3)
        self.jobs.register("clip.highlights", self._highlights_job, limit=3)
        self.jobs.register("clip.compact", self._compact_job, limit=3)
        self.jobs.register("clip.topic.compile", self._topic_job, limit=3)
        self.jobs.register("clip.refine", self._refine_job, limit=3)
        # 切片导出：精确模式是重编码，两个并行已经能把 CPU 吃满；快速模式几乎瞬间。
        self.jobs.register("clip.export", self._clip_export_job, limit=1, pool="heavy")
        # 人脸检测要解码抽帧，同时开两条只会互相拖慢
        self.jobs.register("clip.focus", self._clip_focus_job, limit=1, pool="heavy")
        self.jobs.register("merge.run", self._merge_job, limit=1, pool="heavy")
        # 文案：一条切片一次请求，纯等待，可以并行
        self.jobs.register("clip.copy", self._copy_job, limit=3)
        # 交付：写草稿/OTIO 是磁盘活，降级包可能拷几百 MB，串行更稳
        self.jobs.register("clip.deliver", self._clip_deliver_job, limit=1)

        # ---- M5 专业剪辑核心：代理构建 + 导出队列
        # 编码器探测结论进程内缓存一次：底栏硬件条、代理构建、导出队列共用同一个结论，
        # 不能让「刷新底栏」每次都去跑一遍 ffmpeg -encoders（实测冷启动 300ms 起）。
        self._active_encoder = ""
        # 软编结论单独缓存：`_active_encoder` 是「硬编优先」，本机有 nvenc 时是 h264_nvenc；
        # 降级兜底要的是**真正的软编**（纯 LGPL 构建上 libx264 不存在），两件事不能共用一格。
        self._software_encoder = ""
        # ffprobe 结论按 (mtime, size) 失效：代理判定、底栏、导出预检都要读它，
        # 同一部片被反复问不该反复解码。
        self._media_cache: dict[str, tuple[tuple[int, int], Any]] = {}
        self._proxy = proxy_core.ProxyManager(
            self.cfg.cache_root,
            events=self.events,
            logger=self.logger.info,
        )
        # 导出队列是**独立的有序队列**（D9 §3）：它只管状态机，执行交给 JobManager 的
        # heavy 池——这样「重排优先级」才有意义，也不会绕过全局重任务互斥。
        self._export_queue = exporter.ExportQueue(
            launch=self._launch_export_item,
            on_change=self._broadcast_export_queue,
        )
        self.jobs.register("media.proxy", self._proxy_job, limit=1, pool="heavy")
        self.jobs.register("export.queue.item", self._export_item_job, limit=1, pool="heavy")

        # 自定义处理模式的流水线编排。它只借 jobs/repo/events，不持有自己的队列：
        # 任务终态仍由 JobManager 唯一说了算，这里只负责「按顺序把它们串起来」。
        self.pipelines = task_modes_mod.PipelineCoordinator(self)
        # D4：自动恢复上次退出/崩溃前处于人工挑片挂起态（waiting_review=True）的流水线。
        self.pipelines.restore_waiting_reviews()

        self.router = Router()
        self._register_rpc()

    # ------------------------------------------------------- RPC 装配
    #
    # 显式列一遍而不是反射：这张表就是整个应用的攻击面，写出来才能审。

    def _register_rpc(self) -> None:
        r = self.router
        r.add("app.info", self.app_info)
        r.add("app.legacy_import.run", self.app_legacy_import_run, LegacyImportRunParams)
        r.add("app.bootstrap", self.app_bootstrap)
        r.add("app.settings.get", self.settings_get)
        r.add("app.settings.put", self.settings_put, SettingsPutParams)
        r.add("app.desktop_prefs.get", self.desktop_prefs_get)
        r.add("app.desktop_prefs.put", self.desktop_prefs_put, DesktopPrefsPutParams)
        r.add("app.skin.set", self.skin_set, SkinParams)
        r.add("app.rail.set", self.rail_set, RailParams)
        r.add("library.list", self.library_list, ListParams)
        r.add("library.get", self.library_get, IdParams)
        r.add("library.delete", self.library_delete, IdParams)
        r.add("library.archive", self.library_archive, ArchiveParams)
        r.add("library.delete_preview", self.library_delete_preview, DeletePreviewParams)
        r.add("library.delete_many", self.library_delete_many, DeleteManyParams)
        r.add("style.list", self.style_list)
        r.add("style.get", self.style_get, StyleKeyParams)
        r.add("style.save", self.style_save, StyleSaveParams)
        r.add("style.delete", self.style_delete, StyleKeyParams)
        r.add("style.import", self.style_import, StyleFileParams)
        r.add("style.export", self.style_export, StyleFileParams)
        r.add("style.fonts", self.style_fonts)
        r.add("style.render", self.style_render, StyleRenderParams)
        r.add("style.effective.get", self.style_effective_get, StyleEffectiveParams)
        r.add("style.effective.put", self.style_effective_put, StyleEffectivePutParams)
        r.add("style.effective.reset", self.style_effective_reset, StyleEffectiveResetParams)
        r.add("job.list", self.job_list)
        r.add("job.get", self.job_get, IdParams)
        r.add("job.cancel", self.job_cancel, IdParams)
        r.add("job.retry", self.job_retry, IdParams)
        r.add("job.demo.submit", self.job_demo_submit, DemoParams)
        r.add("bili.auth.status", self.bili_auth_status, BiliAuthStatusParams)
        r.add("bili.auth.qr.generate", self.bili_auth_qr_generate, NoParams)
        r.add("bili.auth.qr.poll", self.bili_auth_qr_poll, BiliQrPollParams)
        r.add("bili.auth.cookies", self.bili_auth_cookies, BiliCookieLoginParams)
        r.add("bili.auth.logout", self.bili_auth_logout, NoParams)
        r.add("download.resolve", self.download_resolve, ResolveParams)
        r.add("download.start", self.download_start, DownloadParams)
        r.add("download.retry_failed", self.download_retry_failed, DownloadRetryParams)
        r.add("download.backends", self.download_backends, NoParams)
        r.add("download.bbdown.install", self.download_bbdown_install, BbdownInstallParams)
        r.add("import.local", self.import_local, ImportParams)
        # 拖拽探测（D14 §14.1）：只读、幂等、容忍缺失路径，绝不抛 RPC 错误。
        r.add("fs.probe_drop", self.fs_probe_drop, FsProbeDropParams)
        r.add("transcribe.start", self.transcribe_start, TranscribeStartParams)
        r.add("transcribe.cancel", self.transcribe_cancel, IdParams)
        r.add("transcribe.models", self.transcribe_models)
        r.add("transcribe.languages", self.transcribe_languages)
        r.add("transcribe.model.download", self.transcribe_model_download, ModelParams)
        r.add("transcribe.model.remove", self.transcribe_model_remove, ModelParams)
        r.add("transcribe.hardware", self.transcribe_hardware)
        # ``transcribe.cuda.install`` **保留为薄转发**：桌面壳与首启向导按这个名字
        # 调它，改名会让 Batch 3 的改动面无谓地推到 Batch 4。语义换成「装底座」。
        r.add("transcribe.cuda.install", self.transcribe_cuda_install)
        r.add("transcribe.runtime.status", self.transcribe_runtime_status)
        r.add("transcribe.runtime.install", self.transcribe_runtime_install, RuntimeInstallParams)
        r.add("transcribe.runtime.import", self.transcribe_runtime_import, RuntimeImportParams)
        r.add("transcribe.model.import", self.transcribe_model_import, ModelImportParams)
        r.add("transcribe.legacy.scan", self.transcribe_legacy_scan)
        r.add("transcribe.legacy.clean", self.transcribe_legacy_clean, LegacyCleanParams)
        r.add("audio.peaks", self.audio_peaks, PeaksParams)
        r.add("subtitle.get", self.subtitle_get, SubtitleGetParams)
        r.add("subtitle.save", self.subtitle_save, SubtitleSaveParams)
        r.add("subtitle.op", self.subtitle_op, SubtitleOpParams)
        r.add("subtitle.split", self.subtitle_split, SplitParams)
        r.add("subtitle.split.apply", self.subtitle_split_apply, ApplySplitParams)
        r.add("subtitle.split.dismiss", self.subtitle_split_dismiss, SplitDismissParams)
        r.add("subtitle.cache.stats", self.subtitle_cache_stats)
        r.add("subtitle.cache.clear", self.subtitle_cache_clear)
        r.add("subtitle.optimize", self.subtitle_optimize, OptimizeParams)
        r.add("subtitle.optimize.apply", self.subtitle_optimize_apply, ApplyOptimizeParams)
        r.add("subtitle.optimize.dismiss", self.subtitle_optimize_dismiss, OptimizeDismissParams)
        r.add("subtitle.rollback", self.subtitle_rollback, IdParams)
        r.add("subtitle.translate", self.subtitle_translate, TranslateParams)
        r.add("subtitle.translation", self.subtitle_translation, TranslationParams)
        r.add(
            "subtitle.translation.apply",
            self.subtitle_translation_apply,
            ApplyTranslationParams,
        )
        r.add("glossary.get", self.glossary_get)
        r.add("glossary.put", self.glossary_put, GlossaryPutParams)
        r.add("glossary.import_csv", self.glossary_import_csv, GlossaryCsvParams)
        r.add("glossary.export_csv", self.glossary_export_csv, GlossaryExportParams)
        r.add("subtitle.export", self.subtitle_export, SubtitleExportParams)
        r.add("subtitle.reveal_export", self.subtitle_reveal_export, SubtitleRevealExportParams)
        r.add("summary.models", self.summary_models)
        r.add("summary.start", self.summary_start, SummaryStartParams)
        r.add("summary.get", self.summary_get, SummaryGetParams)
        r.add("summary.versions", self.summary_versions, IdParams)
        r.add("summary.refine", self.summary_refine, SummaryRefineParams)
        r.add("summary.restore", self.summary_restore, SummaryRestoreParams)
        r.add("summary.export", self.summary_export, SummaryExportParams)
        r.add("summary.roles", self.summary_roles)
        # 轻量总结：不下载视频，只拿字幕。两步分开是因为「有哪些字幕」与「取哪一条」
        # 是两个决定，而第一步要在未登录时也能回答（返回 logged_in=false + 说明）。
        r.add("summary.light.probe", self._light_probe, LightProbeParams)
        r.add("summary.light.prepare", self._light_prepare, LightPrepareParams)
        # 预读缓存的两个入口（↔ bs 的 notes_stats / clear_notes）。名字跟着 WB 的点号
        # 命名域走（summary. 域下已有 9 个），返回体形状照 bs：stats() 的键名与
        # {"removed": n} 都不改，将来两侧对照不用动结构。
        r.add("summary.notes.stats", self.summary_notes_stats)
        r.add("summary.notes.clear", self.summary_notes_clear)
        # 角色提示词真源清单（哪个角色吃哪个 txt、多少字节、sha 前 8 位）。
        # 设置页那个「默认角色」下拉要能说出选中项现在用的是用户写的原文还是压缩版，
        # 判定只有一个出处：core/prompt_source.py，前端不复制映射表。
        r.add("summary.prompt.list", self.summary_prompt_list)
        r.add("collection.list", self.collection_list)
        r.add(
            "summary.collection.overview",
            self.summary_collection_overview,
            CollectionOverviewParams,
        )
        r.add("summary.collection.get", self.summary_collection_get, IdParams)
        r.add("clip.analyze", self.clip_analyze, ClipAnalyzeParams)
        r.add("clip.highlights", self.clip_highlights, ClipHighlightsParams)
        r.add("clip.compact", self.clip_compact, ClipCompactParams)
        r.add("clip.compact.restore", self.clip_compact_restore, ClipCompactRestoreParams)
        r.add("clip.topic.compile", self.clip_topic_compile, ClipTopicCompileParams)
        r.add("clip.refine", self.clip_refine, ClipRefineParams)
        r.add("clip.candidates", self.clip_candidates, IdParams)
        r.add("clip.chapter.merge", self.clip_chapter_merge, ClipChapterMergeParams)
        r.add("clip.update", self.clip_update, ClipUpdateParams)
        r.add("clip.create", self.clip_create, ClipCreateParams)
        r.add("clip.delete", self.clip_delete, ClipDeleteParams)
        r.add("clip.export", self.clip_export, ClipExportParams)
        r.add("clip.export.batch", self.clip_export_batch, ClipExportBatchParams)
        r.add("clip.export.merged", self.clip_export_merged, ClipExportMergedParams)
        r.add("clip.export_preset.list", self.clip_export_preset_list)
        r.add(
            "clip.export_preset.save",
            self.clip_export_preset_save,
            ClipExportPresetSaveParams,
        )
        r.add(
            "clip.export_preset.delete",
            self.clip_export_preset_delete,
            ClipExportPresetDeleteParams,
        )
        r.add("clip.chapters.text", self.clip_chapters_text, ClipChaptersTextParams)
        r.add("clip.chapters.compact", self.clip_chapters_compact, ClipChaptersCompactParams)
        r.add("clip.visual.layout", self.clip_visual_layout, ClipVisualLayoutParams)
        r.add("clip.hud.preview", self.clip_hud_preview, ClipHudPreviewParams)
        r.add("clip.exports", self.clip_exports, ClipExportsParams)
        r.add("clip.deliver", self.clip_deliver, ClipDeliverParams)
        r.add("nle.info", self.nle_info, NleInfoParams)
        r.add("clip.focus", self.clip_focus, ClipFocusParams)
        r.add("clip.focus.save", self.clip_focus_save, ClipFocusSaveParams)
        r.add("clip.focus.analyze", self.clip_focus_analyze, ClipFocusAnalyzeParams)
        r.add("clip.focus.subject", self.clip_focus_subject, ClipFocusSubjectParams)
        r.add("clip.copy", self.clip_copy, ClipCopyParams)
        r.add("clip.copy.save", self.clip_copy_save, ClipCopySaveParams)
        r.add("clip.cover", self.clip_cover, ClipCoverParams)
        r.add("clip.cover.frames", self.clip_cover_frames, ClipCoverFramesParams)
        r.add("clip.cover.upload", self.clip_cover_upload, ClipCoverUploadParams)
        r.add("merge.sources", self.merge_sources, MergeSourcesParams)
        r.add("merge.preflight", self.merge_preflight, MergePreflightParams)
        r.add("merge.start", self.merge_start, MergeStartParams)
        r.add("merge.list", self.merge_list)
        r.add("merge.reveal_output", self.merge_reveal_output, MergeRevealOutputParams)
        # 新建任务页 · 自定义处理模式。list/select/save/delete 是配置面，
        # pending_merges/confirm_merge/cancel_merge 是「手动合并门禁」那三个动作。
        r.add("task_mode.list", self.task_mode_list)
        r.add("task_mode.select", self.task_mode_select, TaskModeSelectParams)
        r.add("task_mode.save", self.task_mode_save, TaskModeSaveParams)
        r.add("task_mode.delete", self.task_mode_delete, TaskModeDeleteParams)
        r.add("task_mode.pending_merges", self.task_mode_pending_merges)
        r.add("task_mode.confirm_merge", self.task_mode_confirm_merge, TaskModeConfirmMergeParams)
        r.add("task_mode.cancel_merge", self.task_mode_cancel_merge, TaskModeCancelMergeParams)
        r.add("task_mode.run_projects", self.task_mode_run_projects, TaskModeRunProjectsParams)
        r.add("task_mode.pending_reviews", self.task_mode_pending_reviews)
        r.add(
            "task_mode.confirm_review",
            self.task_mode_confirm_review,
            TaskModeConfirmReviewParams,
        )
        r.add("task_mode.cancel_review", self.task_mode_cancel_review, TaskModeCancelReviewParams)
        r.add("publish.resolve_video", self.publish_resolve_video, PublishResolveVideoParams)
        r.add("publish.preview", self.publish_preview, PublishPreviewParams)
        r.add("publish.note", self.publish_note, PublishNoteParams)
        r.add("publish.list", self.publish_list, PublishListParams)
        r.add("publish.get", self.publish_get, PublishGetParams)
        r.add("publish.delete", self.publish_delete, IdParams)
        r.add("publish.publish", self.publish_publish, PublishDoParams)
        r.add("publish.withdraw", self.publish_withdraw, PublishWithdrawParams)
        r.add("publish.records", self.publish_records, PublishRecordsParams)
        r.add("publish.regenerate", self.publish_regenerate, PublishRegenerateParams)
        r.add("llm.test", self.llm_test)
        r.add("llm.models", self.llm_models)
        r.add("llm.local.probe", self.llm_local_probe)
        r.add("fs.reveal", self.fs_reveal, RevealParams)
        r.add("app.open_url", self.open_url, OpenUrlParams)
        r.add("app.diagnostics", self.app_diagnostics, DiagnosticsParams)
        r.add("app.onboard", self.app_onboard)
        r.add("app.onboard.done", self.app_onboard_done, OnboardDoneParams)
        r.add("app.demo.import", self.app_demo_import)
        # 搬家一次性提示（task-29）：读 = 有没有该说的，dismiss = 说过了。
        # 注册写在这里，不动 app/rpc.py（那是 bili 的注册表）。
        r.add("app.migration_notice", self.app_migration_notice)
        r.add("app.migration_notice.dismiss", self.app_migration_notice_dismiss)
        r.add("app.log_tail", self.app_log_tail, LogTailParams)
        r.add("fs.pick", self.fs_pick, _PickParams)
        r.add("fs.media", self.fs_media)
        # ---- M5 专业剪辑核心（D15 §15.1 冻结的 11 条，签名零改动）
        r.add("system.hardware.summary", self.system_hardware_summary)
        r.add("media.proxy.status", self.media_proxy_status, ProjectIdParams)
        r.add("media.proxy.ensure", self.media_proxy_ensure, ProxyEnsureParams)
        r.add("media.proxy.clear", self.media_proxy_clear, ProjectIdParams)
        r.add("workspace.recovery.get", self.workspace_recovery_get)
        r.add("workspace.recovery.save", self.workspace_recovery_save, RecoverySaveParams)
        r.add("workspace.recovery.clear", self.workspace_recovery_clear)
        r.add("export.queue.list", self.export_queue_list)
        r.add("export.queue.enqueue", self.export_queue_enqueue, ExportEnqueueParams)
        r.add("export.queue.control", self.export_queue_control, ExportControlParams)
        r.add(
            "export.queue.retry_software",
            self.export_queue_retry_software,
            ExportRetrySoftwareParams,
        )
        # D15-amend-1：第三条 additive RPC，保留原 11 条 + 前两条 additive 的历史语义。
        r.add(
            "export.queue.change_output",
            self.export_queue_change_output,
            ExportChangeOutputParams,
        )

    def dispatch(
        self, method: str, params: Any = None, request_id: str | None = None
    ) -> dict[str, Any]:
        return self.router.dispatch(method, params, request_id)

    # ------------------------------------------------------- M5 专业剪辑核心
    #
    # D15 冻结的 11 条 RPC 的实现层。三条纪律写在这里，后面每个方法都按它走：
    #
    # 1. **代理只服务预览**：ProxyManager 的 source_path 与 proxy_path 是两个格子，
    #    mark_ready 会在写状态前拒绝两者相同；导出/切片仍然走既有母版路径。
    # 2. **落盘路径全部从当前 service 的 config 解析**：恢复快照落
    #    `<db_path 所在目录>/recovery/session-recovery.json`（D15 §15.5 的 data_dir），
    #    代理落 `<cache_root>/proxies/`。隔离夹具因此天然不碰用户真实目录。
    # 3. **事件是快照式**：export.queue.updated 每次广播完整队列；media.proxy.status
    #    直接复用 ProxyManager 的五态广播，不在这里另造一份状态。

    def _data_dir(self) -> Path:
        """service 的数据目录：数据库文件所在目录（D15 §15.5 的 data_dir）。"""
        return Path(self.cfg.db_path).parent

    def _recovery_file(self) -> Path:
        return recovery_core.session_recovery_path(self._data_dir())

    def _encoder_name(self) -> str:
        """编码器探测结论的进程内缓存。

        底栏、代理构建、导出队列共用同一结论。`detect_encoder` 自己按 ffmpeg
        路径缓存，这里再存一层是为了让 service 的生命周期内不再走属性探测；
        没有 ffmpeg 时按软编算，绝不抛错（底栏是首屏的一部分）。

        取二进制用 `getattr` 而不是直接读属性：这是同一条「没有 ffmpeg」契约的
        另一半。不完整的包装（单测里的替身、只实现几个方法的外壳）根本没有
        `ffmpeg` 属性，读属性会抛 `AttributeError`，而它等价于「拿不到路径」——
        该走软编兜底，不该炸。也**不许**因此去补一个假路径让它跑真探测：那会在
        单测里起 ffmpeg 子进程，把确定性用例变成环境相关且慢。
        """
        if not self._active_encoder:
            binary = getattr(self._ffmpeg, "ffmpeg", "") or ""
            self._active_encoder = detect_encoder(binary) if binary else SOFTWARE_ENCODER
        return self._active_encoder

    def _software_encoder_name(self) -> str:
        """软编探测结论的进程内缓存（与 `_encoder_name` 分开一格）。

        `_encoder_name` 是「硬编优先」，本机有 nvenc 时它返回 `h264_nvenc`——拿它当
        软编兜底，等于把硬编名写进「已降级到软编」的命令里，跑起来必然失败。所以兜底名
        必须真探测：`detect_software_encoder` 按 `SOFTWARE_ENCODER_ORDER` 逐个试，
        纯 LGPL 构建上 libx264 不存在就落到 `h264_mf`/`libopenh264`/`mpeg4`。

        没有 ffmpeg 时按 `SOFTWARE_ENCODER` 算，绝不抛错——底栏与代理预检都在首屏路径上。
        取路径同样用 `getattr`，理由见 `_encoder_name`（不完整包装没有 `ffmpeg` 属性
        等价于「没有 ffmpeg」，不是错误）。
        """
        if not self._software_encoder:
            binary = getattr(self._ffmpeg, "ffmpeg", "") or ""
            self._software_encoder = detect_software_encoder(binary) if binary else SOFTWARE_ENCODER
        return self._software_encoder

    def _media_info(self, path: str) -> Any:
        """按 (mtime, size) 缓存的 ffprobe 结果；文件没变就不重复解码。"""
        stat = os.stat(path)
        key = (int(stat.st_mtime_ns), int(stat.st_size))
        cached = self._media_cache.get(path)
        if cached is not None and cached[0] == key:
            return cached[1]
        info = probe_file(path)
        self._media_cache[path] = (key, info)
        return info

    # -------------------------------------------------- system.hardware.summary

    def system_hardware_summary(self) -> dict[str, Any]:
        """底栏硬件状态条：只读、幂等、不跑慢探测（D15 §15.5）。"""
        return hardware_summary(
            self.cfg.media_root,
            encoder=self._encoder_name(),
            nvidia=cached_nvidia(),
        )

    # -------------------------------------------------- media.proxy.*

    def media_proxy_status(self, project_id: str = "") -> dict[str, Any]:
        """代理状态六字段（MediaProxyStatus 逐字）。"""
        pid = str(project_id or "").strip()
        if not pid:
            raise WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        payload = self._proxy.status(pid)
        if payload["status"] != "none":
            return payload
        # 状态表只活在内存里：重启后按「产物在不在」重新判成 ready。
        # 这一条只做只读探测，不广播、不写状态。
        source = self._source_file_or_empty(pid)
        if not source or not Path(source).is_file():
            return payload
        try:
            info = self._media_info(source)
        except (WBError, OSError):
            return payload
        dest = proxy_core.proxy_output_path(self.cfg.cache_root, pid, source)
        if dest.is_file() and dest.stat().st_size > 0:
            payload = dict(payload)
            payload["status"] = "ready"
            payload["progress"] = 100
            payload["proxy_path"] = str(dest)
        payload["codec"] = str(getattr(info, "vcodec", "") or "")
        return payload

    def media_proxy_ensure(self, project_id: str = "", force: bool = False) -> dict[str, Any]:
        """提交后台代理任务；重复调用幂等（building/ready 返回既有 job_id）。"""
        pid = str(project_id or "").strip()
        if not pid:
            raise WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        if self.repo.project_get(pid) is None:
            raise WBError(
                "NOT_FOUND",
                "项目不存在",
                pid,
                msg_code="err.PROJECT_NOT_FOUND",
                msg_params={"project_id": pid},
            )
        current = self._proxy.status(pid)
        if current["status"] in {"queued", "building"}:
            return {"job_id": self._proxy.job_id(pid)}
        if current["status"] == "ready" and current.get("proxy_path"):
            if Path(str(current["proxy_path"])).is_file():
                return {"job_id": self._proxy.job_id(pid)}
        source = self._source_file_or_empty(pid)
        if not source or not Path(source).is_file():
            raise WBError("CONFLICT", "这个项目还没有源视频，无法生成代理")
        info = self._media_info(source)
        codec = str(getattr(info, "vcodec", "") or "")
        dest = proxy_core.proxy_output_path(self.cfg.cache_root, pid, source)
        if dest.is_file() and dest.stat().st_size > 0:
            self._proxy.mark_ready(pid, proxy_path=dest, codec=codec)
            return {"job_id": self._proxy.job_id(pid)}
        need, _reason = proxy_core.needs_proxy(
            codec,
            Path(source).suffix,
            pix_fmt=str(getattr(info, "pix_fmt", "") or ""),
            force_always=bool(force),
        )
        if not need:
            return {"job_id": ""}
        job = self.jobs.submit(
            "media.proxy",
            pid,
            {
                "project_id": pid,
                "source": source,
                "dest": str(dest),
                "codec": codec,
                "width": int(getattr(info, "width", 0) or 0),
                "height": int(getattr(info, "height", 0) or 0),
                "duration_ms": int(getattr(info, "duration_ms", 0) or 0),
            },
        )
        job_id = str(job.get("id") or "")
        self._proxy.mark_queued(
            pid,
            job_id=job_id,
            codec=codec,
            proxy_path=str(dest),
            source_path=source,
        )
        return {"job_id": job_id}

    def media_proxy_clear(self, project_id: str = "") -> dict[str, Any]:
        """清 `<cache_root>/proxies/` 下产物；绝不碰源文件。"""
        pid = str(project_id or "").strip()
        if not pid:
            raise WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        return self._proxy.clear(pid)

    def _proxy_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        """后台代理构建：低优先级 + heavy 池（注册在 __init__ 的 jobs.register）。"""
        pid = str(payload.get("project_id") or ctx.project_id or "")
        source = str(payload.get("source") or "")
        dest = Path(str(payload.get("dest") or ""))
        codec = str(payload.get("codec") or "")
        if not source or not Path(source).is_file():
            self._proxy.mark_error(pid, reason="源视频文件不在了", codec=codec)
            raise WBError(
                "NOT_FOUND", "源视频文件不在了", source, msg_code="err.SOURCE_VIDEO_MISSING"
            )
        if not str(dest):
            self._proxy.mark_error(pid, reason="代理输出路径为空", codec=codec)
            raise WBError("VALIDATION", "代理输出路径为空")
        self._proxy.mark_building(pid)
        encoder = self._encoder_name()
        duration_ms = int(payload.get("duration_ms") or 0)
        last = {"progress": -1}

        def report(progress: int) -> None:
            if progress >= 99 or progress - last["progress"] >= 2:
                last["progress"] = progress
                self._proxy.mark_progress(pid, progress)
            ctx.progress(0.02 + max(0, min(99, progress)) / 100.0 * 0.9)

        try:
            result = proxy_core.run_proxy(
                run=self._ffmpeg.run,
                source=source,
                dest=dest,
                ffmpeg_bin=self._ffmpeg.ffmpeg or "ffmpeg",
                encoder=encoder,
                software_encoder=self._software_encoder_name(),
                width=int(payload.get("width") or 0),
                height=int(payload.get("height") or 0),
                duration_ms=duration_ms,
                on_progress=report,
                on_log=ctx.log,
                should_cancel=ctx.should_cancel,
                on_proc=ctx.register_process,
                timeout=media_timeout(duration_ms / 1000.0),
            )
        except Exception as exc:  # noqa: BLE001 - 归因后再抛，失败态必须落到状态表
            found = ffmpeg_errors_core.diagnose_error(exc, encoder=encoder)
            self._proxy.mark_error(pid, reason=f"{found.code}：{found.human_reason}", codec=codec)
            raise
        ctx.progress(0.96, "校验代理")
        if not dest.is_file() or dest.stat().st_size <= 0:
            self._proxy.mark_error(pid, reason="代理文件没有生成成功", codec=codec)
            raise WBError("PROCESS_FAILED", "代理文件没有生成成功", str(dest))
        try:
            info = self._ffmpeg.probe(dest)
        except Exception as exc:  # noqa: BLE001 - 与编码失败同一条归因出口
            found = ffmpeg_errors_core.diagnose_error(exc, encoder=encoder)
            self._proxy.mark_error(pid, reason=f"{found.code}：{found.human_reason}", codec=codec)
            raise
        self._proxy.mark_ready(pid, proxy_path=dest, codec=str(info.vcodec or codec))
        ctx.progress(1.0, "代理就绪")
        return {
            "proxy_path": str(dest),
            "encoder": result.get("encoder"),
            "fallback": bool(result.get("fallback")),
            "codec": str(info.vcodec or codec),
        }

    # -------------------------------------------------- workspace.recovery.*

    def workspace_recovery_get(self) -> dict[str, Any]:
        return recovery_core.read_session_recovery(self._recovery_file())

    def workspace_recovery_save(
        self, dirty: bool = False, snapshot: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        recovery_core.write_session_recovery(
            self._recovery_file(), dirty=bool(dirty), snapshot=snapshot
        )
        return {"saved": True}

    def workspace_recovery_clear(self) -> dict[str, Any]:
        recovery_core.clear_session_recovery(self._recovery_file())
        return {"cleared": True}

    # -------------------------------------------------- export.queue.*

    def export_queue_list(self) -> list[dict[str, Any]]:
        return self._export_queue.items()

    def export_queue_enqueue(self, items: list[dict[str, Any]] | None = None) -> dict[str, Any]:
        """整批校验后入队；缺字段整批拒绝，磁盘不足的条目单独落 failed。"""
        rows = list(items or [])
        if not rows:
            raise WBError("VALIDATION", "入队清单为空")
        problems: list[str] = []
        for index, row in enumerate(rows, start=1):
            if not isinstance(row, dict):
                problems.append(f"第 {index} 条不是对象")
                continue
            for key in ("project_id", "title", "output_path"):
                if not str(row.get(key) or "").strip():
                    problems.append(f"第 {index} 条缺少 {key}")
        if problems:
            raise WBError("VALIDATION", "导出队列参数不合法", "；".join(problems))
        encoder = self._encoder_name()
        queued: list[str] = []
        for row in rows:
            duration_sec = float(row.get("duration_sec") or 0)
            bitrate_bps = row.get("bitrate_bps")
            estimated = exporter.estimate_output_bytes(duration_sec, bitrate_bps)
            ok, free, _shortfall = exporter.check_disk_headroom(str(row["output_path"]), estimated)
            if not ok:
                diagnosis = ffmpeg_errors_core.disk_full_diagnosis(
                    free, int(estimated * exporter.DISK_HEADROOM_FACTOR)
                )
                self._export_queue.add(
                    project_id=str(row["project_id"]),
                    title=str(row["title"]),
                    output_path=str(row["output_path"]),
                    estimated_bytes=estimated,
                    encoder=encoder,
                    status="failed",
                    error_code=diagnosis.code,
                    error_message=diagnosis.human_reason,
                    params=dict(row.get("params") or {}),
                    duration_sec=duration_sec,
                    bitrate_bps=bitrate_bps,
                )
                continue
            added = self._export_queue.add(
                project_id=str(row["project_id"]),
                title=str(row["title"]),
                output_path=str(row["output_path"]),
                estimated_bytes=estimated,
                encoder=encoder,
                params=dict(row.get("params") or {}),
                duration_sec=duration_sec,
                bitrate_bps=bitrate_bps,
            )
            queued.append(str(added.get("id") or ""))
        if queued:
            self._export_queue.pump()
        return {"queued": queued}

    def export_queue_control(self, id: str = "", action: str = "") -> dict[str, Any]:
        name = str(action or "").strip()
        if name not in exporter.QUEUE_ACTIONS:
            raise WBError("VALIDATION", f"未知队列操作：{action}")
        try:
            self._export_queue.control(str(id or ""), name)
        except ValueError as exc:
            raise WBError("VALIDATION", str(exc)) from exc
        if name == "resume":
            self._export_queue.pump()
        return {"ok": True}

    def export_queue_retry_software(
        self, id: str = "", apply_all_pending: bool = False
    ) -> dict[str, Any]:
        retried = self._export_queue.retry_software(
            str(id or ""), apply_all_pending=bool(apply_all_pending)
        )
        if retried:
            self._export_queue.pump()
        return {"retried": retried}

    def export_queue_change_output(
        self, item_id: str = "", output_path: str = ""
    ) -> dict[str, Any]:
        """D15-amend-1：按原条目内部 params/duration/bitrate 重建一条新任务。"""
        target = str(output_path or "").strip()
        if not target:
            raise WBError("VALIDATION", "输出路径不能为空")
        source = self._export_queue.raw(str(item_id or ""))
        if source is None:
            raise WBError("NOT_FOUND", "导出队列条目不存在", str(item_id))
        was_running = str(source.get("status") or "") == "running"
        changed = self._export_queue.change_output(str(item_id or ""), target)
        if changed is None:
            raise WBError("NOT_FOUND", "导出队列条目不存在", str(item_id))
        # running 条目只在后端异步收尾，不在这里并发启动新条目；其 finally
        # 会再次 pump，把新条目接上。其余情况立即尝试启动。
        if not was_running:
            self._export_queue.pump()
        return {"id": str(changed.get("id") or "")}

    def _broadcast_export_queue(self, items: list[dict[str, Any]]) -> None:
        """D15 §15.2：任何状态变更后广播完整队列快照。"""
        self.events.emit_now("export.queue.updated", items)

    def _launch_export_item(self, item: dict[str, Any]) -> dict[str, Any]:
        """队列泵的 launch 口：把条目交给 JobManager 的 heavy 池。"""
        item_id = str(item.get("id") or "")
        raw = self._export_queue.raw(item_id) or {}
        payload = {
            "item_id": item_id,
            "project_id": str(item.get("project_id") or ""),
            "title": str(item.get("title") or ""),
            "output_path": str(item.get("output_path") or ""),
            "force_software": bool(item.get("force_software")),
            "params": dict(raw.get("params") or {}),
        }
        return self.jobs.submit("export.queue.item", payload["project_id"], payload)

    def _export_item_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        """执行一条导出队列条目。失败按 ffmpeg_errors 归因后落到条目上。"""
        item_id = str(payload.get("item_id") or "")
        output = str(payload.get("output_path") or "")
        params = dict(payload.get("params") or {})
        force = bool(payload.get("force_software"))
        if self._export_queue.raw(item_id) is None:
            return {"skipped": True, "reason": "队列条目已不存在"}
        encoder = self._encoder_name()
        try:
            args = params.get("args")
            if not args:
                source = str(params.get("source") or "")
                if not source or not Path(source).is_file():
                    raise WBError("NOT_FOUND", "导出源文件不在了", source)
                args = exporter.build_args(
                    self._ffmpeg.ffmpeg or "ffmpeg",
                    src=source,
                    dest=output,
                    start_ms=int(params.get("start_ms") or 0),
                    end_ms=int(params.get("end_ms") or 0),
                    mode=str(params.get("mode") or "precise"),
                    subtitle=str(params.get("subtitle") or ""),
                    subtitle_mode=str(params.get("subtitle_mode") or "none"),
                    aspect=str(params.get("aspect") or "16x9"),
                    encoder=encoder,
                    software_encoder=self._software_encoder_name(),
                    force_software=force or bool(params.get("force_software")),
                )
            if not isinstance(args, list) or not args:
                raise WBError("VALIDATION", "导出参数不合法：args 必须是非空字符串数组")
            duration_ms = int(params.get("duration_ms") or 0)
            on_progress = None
            if duration_ms > 0:
                on_progress = _make_ffmpeg_progress(
                    ctx, total_ms=duration_ms, start=0.02, end=0.95, stage="导出"
                )
            ctx.progress(0.02, "开始导出")
            self._ffmpeg.run(
                [str(token) for token in args],
                timeout=media_timeout(duration_ms / 1000.0),
                on_progress=on_progress,
                should_cancel=ctx.should_cancel,
                on_proc=ctx.register_process,
            )
            size = Path(output).stat().st_size if Path(output).is_file() else 0
            if size <= 0:
                raise WBError("PROCESS_FAILED", "导出文件没有生成成功", output)
            self._export_queue.update(
                item_id,
                status="done",
                progress=100,
                encoder=encoder,
                error_code="",
                error_message="",
            )
            ctx.progress(1.0, "完成")
            return {"path": output, "bytes": size}
        except Exception as exc:  # noqa: BLE001 - 归因后落 failed 再抛给任务系统
            found = ffmpeg_errors_core.diagnose_error(exc, encoder=encoder)
            code, reason = found.code, found.human_reason
            if isinstance(exc, WBError) and exc.code in {"NOT_FOUND", "VALIDATION", "CANCELED"}:
                # 这些不是 ffmpeg 的归因范围，保留原始业务码，界面才能说清是
                # 「源文件不在了」而不是笼统的「FFmpeg 执行失败」。
                code, reason = exc.code, exc.message
            self._export_queue.update(
                item_id,
                status="failed",
                progress=0,
                encoder=encoder,
                error_code=code,
                error_message=reason,
            )
            raise
        finally:
            self._export_queue.pump()

    # ------------------------------------------------------- 信息

    def app_info(self) -> dict[str, Any]:
        """首屏需要的一切元信息。

        ``deps`` 报的是"装了没有"，不是"能用"——真实可用性要等到真调用才知道，
        但先把"没装"标出来能省掉一大半"点了没反应"的困惑。
        """
        return {
            "name": APP_NAME,
            "version": __version__,
            "config_path": self.cfg.source_path,
            "db_path": self.cfg.db_path,
            "legacy_import": legacy_import.view(self.cfg, self.repo.conn),
            "log_dir": self.logs["dir"],
            "log_file": self.logs["file"],
            "media_root": self.cfg.media_root,
            # 代理视频落 `<cache_root>/proxies/`：桌面壳要把这个根也加进
            # wb-media:// 白名单，否则代理预览必吃 403。
            "cache_root": self.cfg.cache_root,
            "skin": self.cfg.ui.skin,
            # 界面语言：桌面壳据此切换文案；旧字段缺省时前端按 zh-CN 处理。
            "language": self.cfg.app.language,
            "rail_collapsed": self.cfg.ui.rail_collapsed,
            # 首屏据此决定要不要浮出"五件事体检"（看过就不再弹）
            "onboarded": self.cfg.ui.onboarded,
            "uptime": round(time.time() - self.started_at, 1),
            # 上次退出留下的东西收拾了多少：界面据此决定要不要提醒"有 N 个任务被中断"
            "recovery": getattr(self, "recovery", {}),
            # 生效配置里「bili-scribe 不认识的键」的**键名**（值一律不给，里面可能有密钥）。
            # `load()` 以前会把这些键顺手重写掉，现在只报（见 config.py 那段注释），所以
            # 这里必须给一个能看见的地方：`info` / `--check` 的 json 里能看到，
            # 启动日志里同一条是 warning。空列表 = 干净，界面无需为此多画一栏。
            "foreign_keys": list(getattr(self.cfg, "foreign_keys", [])),
            # 素材盘剩余空间：状态条那一格今天恒显示「磁盘 —」，因为从来没人给过数。
            # 探测失败一律 None（盘拔了 / 网络盘断线 / 目录权限被改），界面画成
            # 「磁盘 ?」——看得懂是「读不到」，不是「没空间」。绝不在这里抛：
            # app.info 一挂，界面连"哪里出错"都显示不出来。
            "disk": disk_usage(self.cfg.media_root),
            "deps": {
                "ffmpeg": bool(self._ffmpeg.ffmpeg),
                "yt_dlp": find_spec("yt_dlp") is not None,
                # **``faster_whisper`` 这个键曾用 ``find_spec`` 判 Python 包在不在。
                # Batch 3 之后那个包已经不需要了（CrispASR 是外部二进制），继续
                # ``find_spec`` 会**恒为 False**，界面就一直挂着「缺 faster-whisper」
                # ——那是个真 bug，不是文案问题。
                # 现在判的是「推理底座装好没有」，键名换成 ``asr_runtime``。
                "asr_runtime": bool(self._runtime_status().get("ready")),
                # 旧键保留并指向同一个值：外部脚本/旧前端读它不会拿到 KeyError，
                # 而拿到的布尔也终于是对的。
                "faster_whisper": bool(self._runtime_status().get("ready")),
            },
        }

    def app_bootstrap(self) -> dict[str, Any]:
        """首屏一次拿全。分四次调用会让界面在弱机器上闪四帧空状态。"""
        return {
            "info": self.app_info(),
            "settings": self.cfg.public_view(),
            "library": self.library_list("", 50, 0),
            "jobs": self.jobs.list(limit=100),
            "styles": self.style_list(),
        }

    def app_legacy_import_run(self, include_credential: bool = False) -> dict[str, Any]:
        """把旧目录的 12 张 wb_* 表分层只读复制进当前连接。"""
        with DB_LOCK:
            result = legacy_import.run(
                self.cfg,
                self.repo.conn,
                include_credential=include_credential,
            )
        if result["credential_imported"]:
            # Store 刚拿到旧 key 与 credential 行，重建登录链路让登录态免重启生效。
            self._gateway = default_gateway(self.cfg.db_path, self.cfg.key_path)
            self._resolver = resolver_mod.Resolver(self._gateway)
        self.events.toast("已从旧目录导入", "success")
        return result

    # ------------------------------------------------------- 设置

    def settings_get(self) -> dict[str, Any]:
        return self.cfg.settings_view()

    def settings_put(self, values: dict[str, Any]) -> dict[str, Any]:
        _reject_dotted(values)
        restarted = self.cfg.apply(values)
        saved = self.cfg.save()
        self._reload_ffmpeg_if_needed(values)
        # 先落盘再通知：通知里带着新皮肤，界面会立刻重绘；
        # 如果落盘失败，前面已经 raise，界面不会显示成"已保存"。
        self.events.emit_now(
            "app.settings",
            {"settings": self.cfg.public_view(), "saved": saved, "restart": restarted},
        )
        if restarted:
            self.events.toast("服务端配置已保存，重开程序后生效", "warning")
        else:
            self.events.toast("设置已保存", "success")
        return {"settings": self.cfg.settings_view(), "saved": saved, "restart": restarted}

    def _reload_ffmpeg_if_needed(self, values: dict[str, Any]) -> bool:
        """改过 FFmpeg 目录就重建 ``self._ffmpeg``，并把两处编码器缓存清空。

        为什么必须在保存后立刻做：``self._ffmpeg`` 是装配时按当时的
        ``cfg.ffmpeg_dir`` 造好的，编码器探测结果（``_active_encoder`` /
        ``_software_encoder``）也一起缓存在实例上。用户在设置页把目录指到另一份
        FFmpeg 之后，若不重建，界面会一直显示「重开程序后生效」，而实际上
        抽帧/合成会继续用旧那份二进制——那是两个不同版本的 FFmpeg 在跑同一份任务。

        返回是否真的重建了（测试要能拿到布尔读数，不必去猜内部状态）。
        """
        storage = values.get("storage") if isinstance(values, dict) else None
        if not isinstance(storage, dict) or "ffmpeg_dir" not in storage:
            return False
        self._ffmpeg = FFmpeg(prefer_dir=self.cfg.ffmpeg_dir)
        self._active_encoder = ""
        self._software_encoder = ""
        return True

    def desktop_prefs_get(self) -> dict[str, Any]:
        """返回完整的桌面壳偏好对象（workbench.json -> desktop）。"""
        return self.cfg.desktop_prefs_view()

    def desktop_prefs_put(self, **patch: Any) -> dict[str, Any]:
        """局部更新桌面偏好；只有显式给出的字段才会被改动。"""
        clean = {key: value for key, value in patch.items() if value is not None}
        result = self.cfg.apply_desktop_prefs(clean)
        # 先改内存再落盘：save 失败会抛，界面不会看到“已保存”。
        self.cfg.save()
        return result

    def skin_set(self, skin: str) -> dict[str, Any]:
        """切皮肤是高频操作，走独立接口：不整份提交设置，也不弹"已保存"。

        仍然要落盘——否则下次启动会闪一下默认皮肤。
        """
        if skin == self.cfg.ui.skin:
            return {"skin": skin}
        self.cfg.apply({"ui": {"skin": skin}})
        self.cfg.save()
        self.events.emit_now("app.skin", {"skin": skin})
        return {"skin": skin}

    def rail_set(self, collapsed: bool) -> dict[str, Any]:
        self.cfg.apply({"ui": {"rail_collapsed": bool(collapsed)}})
        self.cfg.save()
        return {"collapsed": bool(collapsed)}

    # ------------------------------------------------------- 项目库

    def _decorate(self, project: dict[str, Any], with_assets: bool = False) -> dict[str, Any]:
        """给列表行补上前端真正要用的派生字段。

        为什么不把这些字段写进表里：``has_thumb``、``missing`` 都是**磁盘现状**，
        落库那一刻就过期了。用户删掉一个 mp4 再从库里读，必须立刻标红。
        """
        root = str(project.get("root_dir") or "")
        assets = self.repo.asset_list(str(project.get("id") or ""))
        by_kind: dict[str, dict[str, Any]] = {}
        for asset in assets:
            by_kind.setdefault(str(asset.get("kind")), asset)
        source = by_kind.get("source") or {}
        thumb_file = os.path.join(root, "frames", "thumb.jpg")
        row = dict(project)
        row["duration_sec"] = round(float(source.get("duration_ms") or 0) / 1000.0, 1)
        row["bytes"] = int(source.get("bytes") or 0)
        row["asset_count"] = len(assets)
        row["kinds"] = sorted(by_kind)
        row["has_thumb"] = os.path.isfile(thumb_file)
        row["thumb"] = thumb_file if row["has_thumb"] else ""
        row["missing"] = [
            str(a.get("path"))
            for a in assets
            if a.get("path") and not os.path.exists(str(a.get("path")))
        ]
        # 转录状态列表行也要看得到：只转了几个项目时，用户需要一眼分辨"转过没"。
        row["has_transcript"] = os.path.isfile(os.path.join(root, "transcript.json"))
        if with_assets:
            row["assets"] = [
                {**a, "exists": bool(a.get("path")) and os.path.exists(str(a.get("path")))}
                for a in assets
            ]
            transcript = self.repo.transcript_get(str(project.get("id") or ""))
            row["transcript"] = (
                {
                    "id": transcript.get("id"),
                    "language": transcript.get("language") or "",
                    "model": transcript.get("model") or "",
                    "status": transcript.get("status") or "",
                    "segments": len(transcript.get("segments") or []),
                    "srt_path": transcript.get("srt_path") or "",
                    "created_at": transcript.get("created_at") or "",
                }
                if transcript
                else None
            )
        return row

    @staticmethod
    def _library_source_keys(collection: str, group: str) -> tuple[str, str]:
        """来源筛选参数只在这一处校验，列表与批量操作共用同一口径。"""
        collection_key = str(collection or "")
        group_key = str(group or "").strip()
        if group_key and group_key not in SOURCE_GROUPS:
            raise WBError("VALIDATION", f"不支持的来源分组：{group_key}")
        if collection_key and group_key:
            raise WBError("VALIDATION", "collection 与 group 只能二选一")
        return collection_key, group_key

    def _library_facets(
        self,
        query: str,
        include_archived: bool,
        collection: str = "",
        group: str = "",
    ) -> list[dict[str, Any]]:
        """阶段计数（一次 GROUP BY），按 STAGE_ORDER 顺序；历史脏值追加在末尾。

        facets 不带 stage 过滤——它回答"当前搜索/来源下每个阶段各有多少"，
        先按阶段筛就只剩一个桶。stage=="" 时 sum(count)==total 是不变量。
        """
        counts = {
            str(row["stage"] or ""): int(row["count"])
            for row in self.repo.project_stage_counts(
                query,
                include_archived=include_archived,
                collection=collection,
                group=group,
            )
        }
        facets: list[dict[str, Any]] = []
        for key in STAGE_ORDER:
            facets.append({"key": key, "label": stage_label(key), "count": counts.get(key, 0)})
        known = set(STAGE_ORDER)
        for key in sorted(counts):
            if key in known:
                continue
            facets.append({"key": key, "label": stage_label(key), "count": counts[key]})
        return facets

    def library_list(
        self,
        query: str = "",
        limit: int = 50,
        offset: int = 0,
        stage: str = "",
        sort: str = "created_desc",
        include_archived: bool = False,
        collection: str = "",
        group: str = "",
    ) -> dict[str, Any]:
        limit = max(1, min(int(limit), 200))
        offset = max(0, int(offset))
        query_text = str(query or "")
        stage_key = str(stage or "").strip()
        sort_key = str(sort or "created_desc")
        collection_key, group_key = self._library_source_keys(collection, group)

        total = self.repo.project_count(
            query_text,
            stage=stage_key,
            include_archived=include_archived,
            collection=collection_key,
            group=group_key,
        )
        if sort_key == "title":
            # 自然序只能整段算：先拿轻量投影排序，再按排好的 id 取回整行（不是 N+1）。
            projected = self.repo.project_title_rows(
                query_text,
                stage=stage_key,
                include_archived=include_archived,
                collection=collection_key,
                group=group_key,
            )
            projected.sort(
                key=lambda row: (natural_key(str(row.get("title") or "")), str(row.get("id") or ""))
            )
            page = projected[offset : offset + limit]
            projects = self.repo.project_get_many([str(row["id"]) for row in page])
        else:
            projects = self.repo.project_list(
                query_text,
                limit,
                offset,
                stage=stage_key,
                include_archived=include_archived,
                sort=sort_key,
                collection=collection_key,
                group=group_key,
            )
        items = [self._decorate(p) for p in projects]

        visible_total = self.repo.project_count(
            query_text,
            stage=stage_key,
            include_archived=False,
            collection=collection_key,
            group=group_key,
        )
        all_total = self.repo.project_count(
            query_text,
            stage=stage_key,
            include_archived=True,
            collection=collection_key,
            group=group_key,
        )
        return {
            "items": items,
            "total": total,
            "limit": limit,
            "offset": offset,
            "facets": self._library_facets(
                query_text,
                include_archived,
                collection=collection_key,
                group=group_key,
            ),
            "stage_labels": dict(STAGE_LABELS),
            "archived_total": max(0, all_total - visible_total),
        }

    def library_get(self, id: str) -> dict[str, Any]:
        project = self.repo.project_get(id)
        if not project:
            raise WBError("NOT_FOUND", "项目不存在", msg_code="err.PROJECT_NOT_FOUND")
        return {"project": self._decorate(project, with_assets=True)}

    def library_delete(self, id: str) -> dict[str, Any]:
        """只删记录，不删磁盘。删文件是不可逆操作，得走「打开目录」让用户自己动手。"""
        project = self.repo.project_get(id)
        if not project:
            raise WBError("NOT_FOUND", "项目不存在", msg_code="err.PROJECT_NOT_FOUND")
        self.repo.project_delete(id)
        self.events.emit_now("library.changed", {"id": id, "op": "delete"})
        return {"id": id, "removed": True}

    # ------------------------------------------------------- 素材库批量操作

    def _library_target_ids(
        self,
        ids: list[str],
        query: str,
        stage: str,
        collection: str = "",
        group: str = "",
    ) -> list[str]:
        """批量操作的 id 集合：给了 ids 用它，否则按当前筛选现算（只算未归档的）。"""
        collection_key, group_key = self._library_source_keys(collection, group)
        wanted = [str(item) for item in (ids or [])]
        if wanted:
            return list(dict.fromkeys(wanted))
        rows = self.repo.project_title_rows(
            str(query or ""),
            stage=str(stage or ""),
            collection=collection_key,
            group=group_key,
        )
        return [str(row["id"]) for row in rows]

    def library_archive(self, ids: list[str] = [], archived: bool = True) -> dict[str, Any]:
        """批量归档/取消归档。一次调用只发一次 `library.changed`。"""
        wanted = [str(item) for item in (ids or [])]
        if len(wanted) > MAX_BATCH_PROJECTS:
            raise WBError("VALIDATION", f"一次最多归档 {MAX_BATCH_PROJECTS} 个项目")
        result = self.repo.project_archive(wanted, bool(archived))
        if result["changed"]:
            skipped_ids = {str(item["id"]) for item in result["skipped"]}
            self.events.emit_now(
                "library.changed",
                {
                    "op": "archive",
                    "archived": bool(archived),
                    "ids": [pid for pid in dict.fromkeys(wanted) if pid not in skipped_ids],
                },
            )
        return result

    def library_delete_preview(
        self,
        ids: list[str] = [],
        query: str = "",
        stage: str = "",
        collection: str = "",
        group: str = "",
    ) -> dict[str, Any]:
        """删除前给用户看的数字：删几条、其中几条带草稿/切片/候选。"""
        wanted = self._library_target_ids(ids, query, stage, collection, group)
        projects = self.repo.project_get_many(wanted)
        counts = self.repo.project_related_counts([str(p["id"]) for p in projects])
        return {
            "total": len(projects),
            "with_draft": counts["with_draft"],
            "with_clip": counts["with_clip"],
            "with_candidate": counts["with_candidate"],
            "sample_titles": [str(p.get("title") or "") for p in projects[:5]],
        }

    def _write_removed_snapshot(self, projects: list[dict[str, Any]]) -> Path:
        """把要删项目连同三张关联表落一份 json，返回文件路径。

        这是删除前的**唯一退路**：候选片的 start/end 与文案是用户手调过的，
        重建要花模型钱。写到项目自己的目录下（`<root_dir>/_removed/`），
        删库不删盘，所以文件还在用户看得见的地方。
        """
        root = ""
        for project in projects:
            candidate = str(project.get("root_dir") or "")
            if candidate:
                root = candidate
                break
        base = Path(root or self.cfg.media_root) / "_removed"
        stamp = time.strftime("%Y%m%d-%H%M%S")
        target = base / f"{stamp}.json"
        index = 2
        while target.exists():
            target = base / f"{stamp}-{index}.json"
            index += 1
        ids = [str(p["id"]) for p in projects]
        related = self.repo.project_related_rows(ids)
        payload = {
            "created_at": db_now_iso(),
            "projects": projects,
            "publish_note": related["publish_note"],
            "clip": related["clip"],
            "candidate": related["candidate"],
        }
        atomic_write_text(target, json.dumps(payload, ensure_ascii=False, indent=2, default=str))
        return target

    def library_delete_many(
        self,
        ids: list[str] = [],
        query: str = "",
        stage: str = "",
        expect_total: int = 0,
        collection: str = "",
        group: str = "",
    ) -> dict[str, Any]:
        """批量删除：先对账、再留证、最后单事务删。

        `expect_total` 是调用方在预览里看到的数字。对不上说明筛选结果在两次调用之间
        变了（别的窗口刚导入/删除），这时**一条都不删**，让用户刷新后重看。
        """
        raw_ids = [str(item) for item in (ids or [])]
        if len(raw_ids) > MAX_BATCH_PROJECTS:
            raise WBError("VALIDATION", f"一次最多删除 {MAX_BATCH_PROJECTS} 个项目")
        wanted = self._library_target_ids(raw_ids, query, stage, collection, group)
        if len(wanted) > MAX_BATCH_PROJECTS:
            raise WBError(
                "VALIDATION",
                f"筛选结果超过 {MAX_BATCH_PROJECTS} 条，请先缩小范围",
                f"当前筛选命中 {len(wanted)} 条",
            )
        projects = self.repo.project_get_many(wanted)
        existing = {str(p["id"]) for p in projects}
        skipped = [{"id": pid, "reason": "项目不存在"} for pid in wanted if pid not in existing]
        if len(projects) != int(expect_total):
            raise WBError(
                "CONFLICT",
                f"要删除的项目数已变化（预览 {int(expect_total)}，现在 {len(projects)}），请刷新后重试",
            )
        if not projects:
            return {"removed": 0, "skipped": skipped, "snapshot_path": ""}
        snapshot = self._write_removed_snapshot(projects)
        removed = self.repo.project_delete_many([str(p["id"]) for p in projects])
        self.events.emit_now(
            "library.changed",
            {
                "op": "delete",
                "ids": [str(p["id"]) for p in projects],
                "removed": removed,
            },
        )
        return {"removed": removed, "skipped": skipped, "snapshot_path": str(snapshot)}

    def style_list(self) -> list[dict[str, Any]]:
        rows = self.repo.style_list()
        out = []
        for row in rows:
            conf = styles_core.normalize_base(row)
            out.append(
                {
                    "id": conf["id"],
                    "name": conf["name"],
                    "mode": conf["mode"],
                    "layout": conf["layout"],
                    "builtin": bool(row.get("builtin")),
                    "size": int(conf["primary"]["size"]),
                    "font": conf["primary"]["font"],
                    "config": conf,
                }
            )
        return out

    # ------------------------------------------------- 样式编辑（P3-07）
    #
    # 样式的"三处一致"是这里唯一的难点：内存里的 config、wb_style 行、
    # styles/{id}.json 文件。少了文件，导出前换个机器就丢了；少了库行，
    # 界面列表就空。所以 save 一次写三处，delete 一次清两处。

    def _style_dir(self) -> Path:
        path = Path(str(self.cfg.media_root)) / "styles"
        path.mkdir(parents=True, exist_ok=True)
        return path

    def _style_file(self, style_id: str) -> Path:
        return self._style_dir() / f"{style_id}.json"

    def _unique_style_name(self, name: str, *, exclude_id: str = "") -> str:
        """样式名唯一：重名自动加「 2」「 3」……

        `wb_style.name` 上有 UNIQUE。不去重的话，"导入一个同名样式""复制两次副本"
        会直接把 `sqlite3.IntegrityError` 抛成 INTERNAL——用户看到的是一串英文，
        而不是"名字重复了"。自动改名比报错好：约定俗成的做法与文件名去重一致。
        """
        wanted = str(name or "").strip() or "新样式"
        taken = {
            str(row.get("name") or "").strip()
            for row in self.repo.style_list()
            if str(row.get("id") or "") != str(exclude_id or "")
        }
        if wanted not in taken:
            return wanted
        index = 2
        while f"{wanted} {index}" in taken:
            index += 1
        return f"{wanted} {index}"

    def _style_resolve(self, key: str) -> tuple[dict[str, Any], bool, str]:
        """按 id/名字取样式；库里没有就退到内置预设。返回 (样式, 是否内置, 文件路径)。"""
        wanted = str(key or "").strip() or str(self.cfg.subtitle.default_style or "default")
        row = self.repo.style_get(wanted)
        if row:
            conf = styles_core.normalize_base(row)
            return conf, bool(row.get("builtin")), str(self._style_file(conf["id"]))
        preset_id = styles_core.preset_key(wanted)
        for preset in styles_core.builtin_presets():
            if preset_id in {preset["id"], preset["name"]}:
                return styles_core.normalize(preset), True, str(self._style_file(preset["id"]))
        raise WBError("NOT_FOUND", "样式不存在", str(key))

    def style_get(self, id: str = "") -> dict[str, Any]:
        conf, builtin, file_path = self._style_resolve(id)
        _style, warnings = styles_core.validate(conf)
        return {
            "style": conf,
            "builtin": builtin,
            "warnings": warnings,
            "file": file_path,
            "canvas": styles_core.canvas_size(conf),
        }

    def style_save(
        self, id: str = "", name: str = "", config: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        style_id = str(id or "").strip()
        existing: dict[str, Any] | None = None
        if style_id:
            row = self.repo.style_get(style_id)
            if row and row.get("builtin"):
                raise WBError("CONFLICT", "内置样式不可修改，请先复制一份")
            existing = styles_core.normalize_base(row) if row else None
        if not style_id:
            style_id = new_id("sty")
        merged = styles_core.normalize(
            {
                "id": style_id,
                "name": name or (existing or {}).get("name") or "新样式",
                **(config or {}),
            },
            base=existing or styles_core.default_preset(),
        )
        merged["id"] = style_id
        merged["name"] = str(name or merged.get("name") or "新样式").strip() or "新样式"
        style, warnings = styles_core.validate(merged)
        unique = self._unique_style_name(style["name"], exclude_id=style_id)
        renamed = unique != style["name"]
        style["name"] = unique
        row = self.repo.style_upsert(style_id, style["name"], style["mode"], style)
        file_path = self._style_file(style_id)
        _dump_json(file_path, style)
        return {
            "style": style,
            "builtin": False,
            "warnings": warnings,
            "file": str(file_path),
            "renamed": renamed,
            "row": {"id": row.get("id"), "name": row.get("name"), "mode": row.get("mode")},
        }

    def style_delete(self, id: str = "") -> dict[str, Any]:
        row = self.repo.style_delete(str(id or ""))
        file_path = self._style_file(str(row.get("id")))
        try:
            if file_path.is_file():
                file_path.unlink()
        except OSError:
            pass  # 库行已删，残留文件下次 save 会覆盖；不该因此让界面报错
        return {"id": row.get("id"), "removed": True}

    def style_import(self, id: str = "", path: str = "") -> dict[str, Any]:
        source = Path(str(path or ""))
        if not source.is_file():
            raise WBError("NOT_FOUND", "找不到样式文件", str(source))
        try:
            raw = json.loads(source.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError) as exc:
            raise WBError("VALIDATION", "样式文件不是合法 JSON", str(exc)) from exc
        if isinstance(raw, dict) and isinstance(raw.get("config"), dict):
            raw = {**raw["config"], "name": raw.get("name") or raw["config"].get("name", "")}
        if not isinstance(raw, dict):
            raise WBError("VALIDATION", "样式文件应该是一个对象")
        # 导入永远生成新 id：直接覆盖同名样式会让"导入个预设看看"变成事故。
        name = str(raw.get("name") or source.stem or "导入样式").strip()
        return self.style_save(id=new_id("sty"), name=name, config=raw)

    def style_export(self, id: str = "", path: str = "") -> dict[str, Any]:
        conf, builtin, _file = self._style_resolve(id)
        target = (
            Path(str(path or "")).expanduser() if path else self._style_dir() / f"{conf['id']}.json"
        )
        if path:
            roots = self._allowed_roots()
            if not any(is_within(root, target) for root in roots):
                raise WBError("VALIDATION", "样式只能导出到媒体/缓存目录里", str(target))
        _dump_json(target, conf)
        return {
            "path": str(target),
            "bytes": target.stat().st_size if target.is_file() else 0,
            "builtin": builtin,
            "style": conf,
        }

    def style_fonts(self) -> dict[str, Any]:
        """系统已装字体家族（通过 OpenType name 表提取 libass 可命中的 nameID=1）。"""
        fonts = fonts_mod.list_font_families()
        return {
            "fonts": fonts,
            "count": len(fonts),
            "note": "" if fonts else "读不到系统字体列表，可直接手填字体名",
        }

    def style_render(
        self,
        id: str = "",
        config: dict[str, Any] | None = None,
        text: str = "",
        project_id: str = "",
        time_ms: int = -1,
    ) -> dict[str, Any]:
        """真渲一张 PNG。失败就该失败——界面自己退画布预览，别在这里返回假图。

        project_id + time_ms 给了就抽**真实帧**（决策档 Q13）：有项目时优先用该时刻
        的真实字幕文本，没有可用字幕才回落到演示内容。抽帧失败（项目没视频、ffmpeg
        抽不出来）不抛错，退回色块背景并在 note 里说清楚——「预览」这个动作本身
        不该被素材缺失卡死。
        """
        if config:
            base = None
            if id:
                try:
                    base, _builtin, _file = self._style_resolve(id)
                except WBError:
                    base = None
            style = styles_core.normalize({**config, "id": id or "preview"}, base=base)
        else:
            style, _builtin, _file = self._style_resolve(id)
        style, warnings = styles_core.validate(style)
        canvas = styles_core.canvas_size(style)
        height = int(canvas["height"])

        note = ""
        frame_path = ""
        texts: list[str] | None = [text] if str(text or "").strip() else None
        pid = str(project_id or "").strip()
        at_ms = int(time_ms if time_ms is not None else -1)
        if pid:
            picked = self._style_preview_texts(pid, at_ms)
            if picked:
                texts = picked
            else:
                note = "这个视频还没有可用字幕，预览用的是示例文本"
            frame_path = self._style_preview_frame(pid, at_ms)

        ass_body = styles_core.preview_ass(
            fonts_mod.resolve_style_fonts(style), height=height, texts=texts
        )
        ffmpeg, _probe = self._ffmpeg.require()
        cache = Path(str(self.cfg.cache_root)) / "previews"
        cache.mkdir(parents=True, exist_ok=True)
        # 文件名带时间戳只到秒：同一秒里连点两次「真实渲染」会互相覆盖，
        # 用户看到的可能是上一次的图。unique_path 保证每次都留一张。
        stamp = time.strftime("%Y%m%d-%H%M%S")
        ass_path = unique_path(cache / f"style-{stamp}.ass")
        png_path = unique_path(Path(str(self.cfg.media_root)) / "previews" / f"style-{stamp}.png")
        png_path.parent.mkdir(parents=True, exist_ok=True)
        ass_path.write_text(ass_body, encoding="utf-8")
        if frame_path:
            source = ["-i", frame_path]
        else:
            background = str((style.get("preview") or {}).get("background") or "dark")
            color = {"light": "0xF7F6F1", "image": "0x14181A"}.get(background, "0x14181A")
            source = [
                "-f",
                "lavfi",
                "-i",
                f"color=c={color}:s={canvas['width']}x{canvas['height']}:d=1",
            ]
        self._ffmpeg.run(
            [
                ffmpeg,
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                *source,
                "-vf",
                subtitle_filter(ass_path),
                "-frames:v",
                "1",
                str(png_path),
            ]
        )
        if not png_path.is_file() or png_path.stat().st_size == 0:
            raise WBError("PROCESS_FAILED", "渲染没有产生图片")
        return {
            "path": str(png_path),
            "width": canvas["width"],
            "height": canvas["height"],
            "style_id": str(style.get("id") or ""),
            "warnings": warnings,
            "ass": str(ass_path),
            "bytes": png_path.stat().st_size,
            "frame": frame_path,
            "real_frame": bool(frame_path),
            "note": note,
        }

    def _style_preview_texts(self, project_id: str, time_ms: int) -> list[str] | None:
        """该时刻真实字幕的两行文本；没有可用字幕返回 None（调用方退演示内容）。"""
        try:
            segments = self._candidate_segments({"project_id": project_id})
        except WBError:
            return None
        if not segments:
            return None
        pick = segments[0]
        if time_ms >= 0:
            hit = [s for s in segments if int(s["start_ms"]) <= time_ms < int(s["end_ms"])]
            if hit:
                pick = hit[0]
            else:
                # 该时刻没有字幕：取时间上最近的一条，别让预览空着
                pick = min(segments, key=lambda s: abs(int(s["start_ms"]) - time_ms))
        lines = pick.get("lines")
        if isinstance(lines, list) and lines:
            return [str(line) for line in lines if str(line).strip()] or None
        text = str(pick.get("text") or "").strip()
        return [text] if text else None

    def _style_preview_frame(self, project_id: str, time_ms: int) -> str:
        """抽一张真实帧当预览底图。抽不出来就返回空串（调用方退色块）。"""
        try:
            assets = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"]
        except Exception:  # noqa: BLE001 —— 预览不该因为读库失败整块挂掉
            return ""
        if not assets:
            return ""
        src = str(assets[0].get("path") or "")
        if not src or not Path(src).is_file():
            return ""
        at = max(0.0, float(time_ms) / 1000.0) if time_ms and time_ms > 0 else 0.0
        cache = Path(str(self.cfg.cache_root)) / "previews"
        cache.mkdir(parents=True, exist_ok=True)
        target = unique_path(cache / f"frame-{time.strftime('%Y%m%d-%H%M%S')}.png")
        ffmpeg, _probe = self._ffmpeg.require()
        try:
            self._ffmpeg.run(
                [
                    ffmpeg,
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-y",
                    "-ss",
                    f"{at:.3f}",
                    "-i",
                    src,
                    "-frames:v",
                    "1",
                    str(target),
                ]
            )
        except WBError:
            return ""
        return str(target) if target.is_file() and target.stat().st_size > 0 else ""

    # ------------------------------------------------ 有效样式（作用域 / 覆盖 / 快照）
    #
    # 优先级（决策档与规划书 §3 同一条）：
    #   显式 style_id > 项目覆盖 > 全局 default_style_config > 全局 default_style > 内置 default
    # 每一次"取有效样式"都必须走 effective_style()，别在别处再拼一遍优先级——
    # 预览、导出、烧录三处各拼一次，迟早有一处顺序写反，表现为"预览对、成片不对"。

    def _project_or_404(self, project_id: str) -> dict[str, Any]:
        row = self.repo.project_get(str(project_id or ""))
        if not row:
            raise WBError("NOT_FOUND", "找不到这个视频", str(project_id))
        return row

    def _global_style_config(self) -> dict[str, Any]:
        """全局工作配置：配过就是那份，没配过就由 default_style 现推一份。"""
        raw = getattr(self.cfg.subtitle, "default_style_config", None) or {}
        if isinstance(raw, dict) and raw:
            return styles_core.normalize(raw)
        style_id = str(getattr(self.cfg.subtitle, "default_style", "") or "default")
        conf, _builtin, _file = self._style_resolve(style_id)
        return styles_core.normalize(conf)

    def effective_style(
        self, project_id: str = "", style_id: str = ""
    ) -> tuple[dict[str, Any], str]:
        """取有效样式，返回 (样式, 作用域)。作用域 ∈ {style_id, project, global}。"""
        explicit = str(style_id or "").strip()
        if explicit:
            conf, _builtin, _file = self._style_resolve(explicit)
            return styles_core.normalize(conf), "style_id"
        pid = str(project_id or "").strip()
        if pid:
            override = self.repo.project_style_get(pid)
            if isinstance(override, dict) and override:
                return styles_core.normalize(override), "project"
        return self._global_style_config(), "global"

    @staticmethod
    def style_hash(style: dict[str, Any]) -> str:
        """样式指纹：同一份配置永远同一串，任何字段变了就变。

        任务 payload 里存这个，用来判断"这个任务的成片是按哪一版样式烧的"。
        用 sort_keys 而不是有序序列化：字段顺序不是语义，键值才是。
        """
        body = json.dumps(style, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        return hashlib.sha1(body.encode("utf-8")).hexdigest()[:16]

    def _actual_fonts(self, style: dict[str, Any]) -> dict[str, Any]:
        """实际会用的字体：请求的字体不在系统里就说明用了哪个后备（Q16）。

        只读注册表，不扫描字体文件——扫描要解析 TTF，慢且没必要。
        """
        available = {name.lower(): name for name in self.style_fonts().get("fonts") or []}
        fallback = styles_core.FONT_FALLBACK
        used: dict[str, str] = {}
        missing: list[str] = []
        for key in ("primary", "secondary"):
            face = style.get(key) or {}
            wanted = str(face.get("font") or "").strip()
            resolved_wanted = fonts_mod.resolve_font_family(wanted) if wanted else ""
            hit = available.get(resolved_wanted.lower()) or available.get(wanted.lower())
            if hit:
                used[key] = hit
                continue
            missing.append(wanted or "(空)")
            used[key] = available.get(fallback.lower(), fallback)
        rnd = style.get("rounded") or {}
        rounded_font = str(rnd.get("font") or "").strip()
        resolved_rounded = fonts_mod.resolve_font_family(rounded_font) if rounded_font else ""
        if rounded_font and (
            resolved_rounded.lower() not in available and rounded_font.lower() not in available
        ):
            missing.append(rounded_font)
        return {
            "fonts": used,
            "missing": missing,
            "fallback": fallback,
            "note": (
                f"这些字体这台机器上没有：{'、'.join(missing)}；实际用 {fallback} 渲染"
                if missing
                else ""
            ),
        }

    def _style_digest(self, project_id: str = "", style_id: str = "") -> tuple[dict[str, Any], str]:
        """有效样式 + 指纹，一次算好。

        导出计划与 skip_exported 判断都从这里取：**签名只能有一个 owner**。
        两处各拼一份的后果已经出现过——签名里加了 style_hash、跳过逻辑没跟，
        于是「同样的参数」永远匹配不上，skip_exported 形同关闭。
        """
        style, _scope = self.effective_style(project_id=project_id, style_id=style_id)
        validated, _warnings = styles_core.validate(style)
        return validated, self.style_hash(validated)

    def style_effective_get(self, project_id: str = "") -> dict[str, Any]:
        """当前作用域的有效样式。**只读**：查看项目不会创建覆盖（决策档补充约束）。"""
        pid = str(project_id or "").strip()
        if pid:
            self._project_or_404(pid)
        style, scope = self.effective_style(project_id=pid)
        validated, warnings = styles_core.validate(style)
        global_conf = self._global_style_config()
        return {
            "config": validated,
            "scope": scope,
            "inherited": scope != "project",
            "base_preset_id": str(validated.get("base_preset_id") or ""),
            "revision": self.style_hash(validated),
            "global_revision": self.style_hash(global_conf),
            "warnings": warnings,
            "actual_fonts": self._actual_fonts(validated),
            # 两个画布不是一回事：canvas 是预览用的缩略尺寸（1280×720），
            # reference 是字号的实际基准（1920×1080）。界面要同时显示——
            # 只给 canvas，用户会以为"72 号"是按 1280 宽算的，换到成片上对不上。
            "canvas": styles_core.canvas_size(validated),
            "reference": styles_core.reference_canvas(validated),
        }

    def style_effective_put(
        self,
        project_id: str = "",
        config: dict[str, Any] | None = None,
        base_preset_id: str = "",
        revision: str = "",
    ) -> dict[str, Any]:
        """保存当前作用域。

        - 全局：写进 config.subtitle.default_style_config 并落盘（显式保存才写文件）。
        - 项目：写 wb_project.subtitle_style_json（整份覆盖）。

        无效输入**不落盘**：validate 先跑，错了整份拒收，上一份有效配置原样保留
        （决策档补充约束）。revision 是乐观锁，只防"旧窗口覆盖新改动"。
        """
        pid = str(project_id or "").strip()
        if pid:
            self._project_or_404(pid)
        current, scope = self.effective_style(project_id=pid)
        if str(revision or "").strip() and str(revision) != self.style_hash(current):
            raise WBError(
                "CONFLICT",
                "这份样式已经被别处改过了，刷新后再改",
                {"current_revision": self.style_hash(current)},
            )
        base = styles_core.normalize(current)
        merged = styles_core.normalize(config or {}, base=base)
        if base_preset_id:
            merged["base_preset_id"] = str(base_preset_id)
        style, warnings = styles_core.validate(merged)
        if pid:
            self.repo.project_style_put(pid, style)
            self.events.emit("library.changed", {"project_id": pid, "reason": "style.effective"})
        else:
            self.cfg.subtitle.default_style_config = style
            self.cfg.save()
            self.events.emit("config.changed", {"scope": "subtitle.default_style_config"})
        # 返回**保存后**的作用域，不是保存前解析到的那个：在项目页第一次保存时
        # 前一刻还是 global（在继承），保存完就是 project。回保存前的值会让界面
        # 继续显示"正在继承"，用户以为没存上，再点一次才发现其实存了。
        saved_scope = "project" if pid else "global"
        return {
            "config": style,
            "scope": saved_scope,
            # get / put / reset 三处返回同构：前端只看 inherited，不用各处猜 scope
            "inherited": saved_scope != "project",
            "previous_scope": scope,
            "revision": self.style_hash(style),
            "warnings": warnings,
            "saved": True,
        }

    def style_effective_reset(self, project_id: str = "") -> dict[str, Any]:
        """恢复继承：项目写 NULL（回到全局），全局清掉工作配置（回到内置 default）。"""
        pid = str(project_id or "").strip()
        if pid:
            self._project_or_404(pid)
            self.repo.project_style_clear(pid)
            self.events.emit("library.changed", {"project_id": pid, "reason": "style.effective"})
        else:
            self.cfg.subtitle.default_style_config = {}
            self.cfg.subtitle.default_style = "default"
            self.cfg.save()
            self.events.emit("config.changed", {"scope": "subtitle.default_style_config"})
        style, scope = self.effective_style(project_id=pid)
        validated, warnings = styles_core.validate(style)
        return {
            "config": validated,
            "scope": scope,
            # 与 get / put 同构：前端拿同一份字段判断「还在继承吗」，
            # 少一个 inherited，页面就只能靠 scope 猜，两处判法迟早不一致。
            "inherited": scope != "project",
            "revision": self.style_hash(validated),
            "warnings": warnings,
            "reset": True,
        }

    def _style_ass_text(
        self,
        style: dict[str, Any],
        segments: list[dict[str, Any]],
        *,
        height: int = 0,
        start_ms: int = 0,
        end_ms: int = 0,
    ) -> str:
        """把样式与字幕段渲成一份 ASS 文本（导出与烧录共用同一入口）。"""
        items = segments
        if start_ms or end_ms:
            items = subtitles.window(segments, start_ms, end_ms)
        return subtitles.format_ass(items, style=style, height=height)

    # ------------------------------------------------------- 任务

    def job_list(self) -> list[dict[str, Any]]:
        # 任务中心一屏要看的是"最近干了什么"。批量下载一次能生出几十条子任务，
        # 50 条不到一天就被翻过去，用户会以为更早的任务丢了。100 条是上限：
        # wb_job 每行只有几百字节，一次 100 行仍然是一次索引扫描。
        # app_bootstrap 的首屏摘要同样走 100：状态条只数内存里那份 jobs，
        # 首屏若只给 20 条，排在第 21 位之后的长任务会让底栏误报「无进行中任务」。
        return self.jobs.list(limit=100)

    def job_get(self, id: str) -> dict[str, Any]:
        return self.jobs.get(id)

    def job_cancel(self, id: str) -> dict[str, Any]:
        """取消。pipeline.run 要连带撤掉它派出去的一整串子任务。

        为什么不直接走 jobs.cancel：父任务不在 JobManager 的线程表里
        （它自己写库、不占信号量），jobs.cancel 只能把库里那行标一下，
        真正在跑的下载/转录一条都不会停。
        """
        job = self.jobs.get(id)
        if str(job.get("type") or "") == PIPELINE_JOB_TYPE:
            return self.pipelines.cancel_pipeline(id)
        return self.jobs.cancel(id)

    def job_retry(self, id: str) -> dict[str, Any]:
        """重试。父任务走「续跑」，子任务走「重试 + 回挂」。"""
        job = self.jobs.get(id)
        if str(job.get("type") or "") == PIPELINE_JOB_TYPE:
            return self.pipelines.resume_pipeline(id)
        new_job = self.jobs.retry(id)
        payload = new_job.get("payload") if isinstance(new_job.get("payload"), dict) else {}
        pipeline_id = str((payload or {}).get("pipeline_id") or "")
        if pipeline_id:
            # 单步重试出来的新任务必须接回原父卡，否则折叠栏里会多一张孤立卡片。
            self.pipelines.attach_retried_child(pipeline_id, id, new_job)
        return new_job

    def job_demo_submit(self, seconds: float = 10.0) -> dict[str, Any]:
        return self.jobs.submit("dev.demo", payload={"seconds": float(seconds)})

    def _demo_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        """Phase 0 的验收替身：验证进度 / 取消 / 重试三条链路都通。

        Phase 1 起真实任务（download / transcribe / …）陆续注册进同一个 JobManager，
        这个 handler 保留为"环境自检"入口。
        """
        total = max(0.5, float(payload.get("seconds", 10.0)))
        steps = max(1, int(total * 10))
        for index in range(steps + 1):
            ctx.check_cancel()
            ctx.progress(index / steps, stage=f"演示任务 {index * 100 // steps}%")
            if index % 10 == 0:
                ctx.log(f"[demo] {index // 10}s / {total:.0f}s")
            time.sleep(0.1)
        return {"seconds": total}

    # ------------------------------------------------------- 下载 / 导入

    # ------------------------------------------------- B 站账号登录（Batch 2 / D4）

    @staticmethod
    def _bili_redact(text: str, *secrets: str) -> str:
        out = str(text or "")
        for secret in secrets:
            if secret and secret.strip():
                out = out.replace(secret.strip(), "***")
        return out

    def _clear_bili_cookie_file(self) -> None:
        """清理导出的明文 cookies.bili.txt 缓存，使下次下载从新会话重新导出。"""
        path = self._cookie_path()
        cookies_mod.remove(path)
        if os.path.isfile(path):
            try:
                os.remove(path)
            except OSError:
                pass
        self._cookie_file = None
        self._gateway.cache.clear()

    def _bili_identity_safe(self, client: Any) -> dict[str, Any] | None:
        try:
            ident = client.identity()
            return ident if isinstance(ident, dict) else None
        except Exception:  # noqa: BLE001 - 网络抖动/超时不打断登录态查询
            return None

    def _bili_status_dict(
        self, client: Any | None = None, *, verify: bool = True
    ) -> dict[str, Any]:
        """组装统一登录态摘要；verify=False 且本地已有 mid/uname 时不发起 identity 网络请求。"""

        empty = {
            "logged_in": False,
            "mid": "",
            "uname": "",
            "face": "",
            "vip_status": 0,
            "vip_label": "",
        }
        try:
            if client is None:
                client = self._gateway.client()
        except Exception:  # noqa: BLE001
            return empty
        logged_in = False
        try:
            flag = getattr(client, "is_logged_in", False)
            logged_in = bool(flag() if callable(flag) else flag)
        except Exception:  # noqa: BLE001
            logged_in = False
        saved: dict[str, Any] = {}
        try:
            store = getattr(client, "store", None)
            cred = store.get_credential() if store is not None else None
            if isinstance(cred, dict):
                saved = cred
        except Exception:  # noqa: BLE001
            saved = {}
        if not logged_in:
            try:
                snap = client.cookies if isinstance(getattr(client, "cookies", None), dict) else {}
                logged_in = bool(snap.get("SESSDATA") and snap.get("bili_jct"))
            except Exception:  # noqa: BLE001
                logged_in = False
        if not logged_in:
            return empty
        saved_mid = str(saved.get("mid") or "").strip()
        saved_uname = str(saved.get("uname") or "").strip()
        should_verify = verify or not (saved_mid or saved_uname)
        ident = self._bili_identity_safe(client) if should_verify else None
        mid = str((ident or {}).get("mid") or saved_mid)
        uname = str((ident or {}).get("uname") or saved_uname)
        face = str((ident or {}).get("face") or saved.get("face") or "")
        raw_vip = (ident or {}).get("vip_status")
        if raw_vip is not None:
            try:
                vip_status = int(raw_vip)
            except (TypeError, ValueError):
                vip_status = 0
        else:
            vip_status = 1 if (ident or {}).get("vip") else 0
        vip_label = str((ident or {}).get("vip_label") or ("大会员" if vip_status == 1 else ""))
        return {
            "logged_in": True,
            "mid": mid,
            "uname": uname,
            "face": face,
            "vip_status": vip_status,
            "vip_label": vip_label,
        }

    def bili_auth_status(self, verify: bool = False) -> dict[str, Any]:
        """查询当前 Sublate 独立凭据库（wb.db + key.bin）中的 B 站登录态。绝不抛错。"""
        try:
            return self._bili_status_dict(verify=bool(verify))
        except Exception:  # noqa: BLE001 - 状态口永远容错返回，不让设置页打不开
            return {
                "logged_in": False,
                "mid": "",
                "uname": "",
                "face": "",
                "vip_status": 0,
                "vip_label": "",
            }

    def bili_auth_qr_generate(self) -> dict[str, Any]:
        from video_workbench.core.qrcode_local import qr_svg_data_url

        try:
            client = self._gateway.client()
            data = client.qr_generate()
        except Exception as exc:  # noqa: BLE001
            raise map_bili_error(exc, "获取登录二维码") from exc
        url = str((data or {}).get("url") or "")
        key = str((data or {}).get("key") or "")
        if not url or not key:
            raise WBError(
                "BILI_ERROR", "获取登录二维码失败：接口未返回完整地址或 key", retryable=True
            )
        return {"key": key, "url": url, "qr_data_url": qr_svg_data_url(url)}

    def bili_auth_qr_poll(self, key: str = "") -> dict[str, Any]:
        key = str(key or "").strip()
        if not key:
            raise WBError("VALIDATION", "二维码 key 不能为空")
        try:
            client = self._gateway.client()
            res = client.qr_poll(key)
        except Exception as exc:  # noqa: BLE001
            raise map_bili_error(exc, "查询扫码状态") from exc
        raw_code = (res or {}).get("status", (res or {}).get("code", -1))
        try:
            code = int(raw_code)
        except (TypeError, ValueError):
            code = -1
        mapped = {
            86101: "waiting",
            86090: "scanned",
            86038: "expired",
            0: "confirmed",
        }.get(code, "unknown")
        message = str((res or {}).get("message") or "")
        if mapped == "confirmed":
            try:
                client.save_session()
            except Exception as exc:  # noqa: BLE001
                raise map_bili_error(exc, "保存 B 站登录凭据") from exc
            self._clear_bili_cookie_file()
            status = self._bili_status_dict(client)
            status["logged_in"] = True
            return {
                "status": mapped,
                "code": code,
                "message": message,
                **status,
            }
        return {
            "status": mapped,
            "code": code,
            "message": message,
            "logged_in": False,
            "mid": "",
            "uname": "",
            "face": "",
            "vip_status": 0,
            "vip_label": "",
        }

    def bili_auth_cookies(
        self, sessdata: str = "", bili_jct: str = "", dedeuserid: str = ""
    ) -> dict[str, Any]:
        sessdata = str(sessdata or "").strip()
        bili_jct = str(bili_jct or "").strip()
        dedeuserid = str(dedeuserid or "").strip()
        if not sessdata or not bili_jct:
            raise WBError("VALIDATION", "SESSDATA 与 bili_jct 都必须填写")
        try:
            client = self._gateway.client()
            client.login_with_cookies(sessdata, bili_jct, dedeuserid)
        except Exception as exc:  # noqa: BLE001
            mapped = map_bili_error(exc, "验证 Cookie 登录")
            raise WBError(
                mapped.code,
                self._bili_redact(mapped.message, sessdata, bili_jct),
                self._bili_redact(mapped.detail, sessdata, bili_jct),
                retryable=mapped.retryable,
            ) from None
        self._clear_bili_cookie_file()
        status = self._bili_status_dict(client)
        status["logged_in"] = True
        return status

    def bili_auth_logout(self) -> dict[str, Any]:
        try:
            client = self._gateway.client()
            client.logout()
        except Exception as exc:  # noqa: BLE001
            raise map_bili_error(exc, "退出 B 站登录") from exc
        self._clear_bili_cookie_file()
        return {"logged_in": False}

    def _cookie_path(self) -> str:
        """导出的明文 Cookie 落点：缓存目录，不是系统临时目录。

        以前写在 ``tempfile.gettempdir()`` 下、固定名 ``video-workbench-cookies.txt``，
        两个问题：① 那是**全机器共用**的目录，任何本机进程都能读到 SESSDATA；
        ② ``close()`` 从来不删它，docstring 承诺的"退出即失效"从没兑现
        （实测 ``$TEMP/video-workbench-cookies.txt`` 715 B、7 个键全非空）。
        现在落到 ``cache_root``（跟着配置走，隔离夹具能把它关在临时目录里），
        写入走 ``infra/cookies.write_netscape``（原子替换 + chmod 0600），
        退出时 ``close()`` 删掉。
        """
        return str(Path(self.cfg.cache_root) / "cookies.bili.txt")

    def _cookies(self) -> str | None:
        """把共用的登录态导成 Netscape cookie 文件，路径交给 yt-dlp。

        裸登录失败时 yt-dlp 还能下 480P，但"用户明明登录了却只能看 480P"
        是最容易被当成 bug 报上来的事，所以有 cookie 就一定带上。

        **这是明文凭据**：只挑 B站 的键（``cookies_mod.BILI_COOKIE_KEYS``）、
        权限 0600、超 6 小时重新导（SESSDATA 会滚）、进程退出删除。
        """
        path = self._cookie_path()
        if os.path.isfile(path) and not cookies_mod.is_stale(path):
            self._cookie_file = path
            return path
        try:
            client = self._gateway.client()
        except WBError:
            return None
        written = cookies_mod.export_from_client(client, path)
        if written is None:
            return None
        self._cookie_file = str(written)
        return self._cookie_file

    @staticmethod
    def _probe(path: str | os.PathLike[str]) -> Any:
        return probe_file(path)

    @staticmethod
    def _thumb(video: str | os.PathLike[str], root: str) -> Any:
        """下载完抽一帧当封面。ffmpeg 不在就返回 None，绝不抛到下载链上。"""
        return make_thumbnail(video, root)

    def download_resolve(self, url: str) -> dict[str, Any]:
        """解析链接，但**不建任务**：先让用户看清要下多少集再决定。"""
        if not str(url or "").strip():
            raise WBError(
                "VALIDATION",
                "请先粘贴视频链接（B站或 YouTube）",
                msg_code="err.DOWNLOAD_URL_REQUIRED",
            )
        self._bind_youtube_client()
        return self._resolver.resolve(str(url).strip()).to_payload()

    def _bind_youtube_client(self) -> None:
        """每次解析前把当前配置里的 YouTube cookies/proxy 注入 Resolver。

        设置页改完立即生效，不需要重启；B 站那条路完全不受影响。
        """
        self._resolver.youtube_client = youtube_core.YouTubeClient(
            cookies_file=str(self.cfg.download.youtube_cookies_file or ""),
            proxy=str(self.cfg.download.proxy or ""),
            yt_dlp_path=str(self.cfg.download.yt_dlp_path or ""),
        )

    def download_start(
        self,
        url: str = "",
        quality: str = "1080P",
        items: list[dict[str, Any]] | None = None,
        up_name: str = "",
        collection_title: str = "",
        backend: str = "",
        mode_id: str = "",
        steps: list[dict[str, Any]] | None = None,
        out_dir: str = "",
        use_auto_subtitle: bool = False,
    ) -> dict[str, Any]:
        """建一个批量下载任务。单集也走批量——只有一条代码路径才不会被漏测。"""
        quality = normalize_quality(quality)
        if quality not in QUALITY_VALUES:
            quality = "1080P"
        backend = str(backend or "").strip().lower()
        if backend and backend not in BACKENDS:
            raise WBError(
                "VALIDATION",
                "下载后端只能是 ytdlp 或 bbdown",
                backend,
                msg_code="err.DOWNLOAD_BACKEND_INVALID",
            )
        resolved_out_dir = (
            str(self._resolve_manual_out_dir(out_dir)) if str(out_dir or "").strip() else ""
        )
        rows = [dict(i) for i in (items or []) if isinstance(i, dict)]
        title = ""
        page_count = len(rows)
        if not rows:
            self._bind_youtube_client()
            res = self._resolver.resolve(str(url or "").strip())
            rows = [it.to_payload() for it in res.items]
            title = res.title
            up_name = up_name or res.up_name
            collection_title = collection_title or res.collection_title
            page_count = max(1, len(res.items))
        if not rows:
            raise WBError(
                "BILI_ERROR", "这个链接里没有可下载的视频", msg_code="err.DOWNLOAD_NO_ITEMS"
            )
        # 父任务必须在子任务之前落库并推 job.created：反过来的话「全部」视图
        # 会先画出那张孤立的下载体卡片，几百毫秒后才被折叠栏吞掉——用户看到的是闪一下。
        # 只有调用方**明确**要跑处理模式时才解析步骤：不带 steps/mode_id 的下载
        # 是纯下载，不该因为"当前有个激活模式"就凭空多出一条流水线。
        items = (
            self.pipelines.resolve_steps(steps, mode_id)
            if steps or str(mode_id or "").strip()
            else []
        )
        run = None
        if items:
            run = self.pipelines.create_pipeline(
                mode_id=mode_id,
                source_kind="download",
                title=title or collection_title or "下载后处理",
                collection_title=collection_title,
                out_dir=resolved_out_dir,
                steps=items,
            )
        pipeline_id = run.pipeline_id if run is not None else ""
        with self.jobs.bind_pipeline(pipeline_id):
            job = self.jobs.submit(
                BATCH_TYPE,
                None,
                {
                    "items": rows,
                    "quality": quality,
                    "up_name": up_name,
                    "collection_title": collection_title,
                    "page_count": page_count,
                    "title": title,
                    "backend": backend,
                    "use_auto_subtitle": bool(use_auto_subtitle),
                },
            )
        out: dict[str, Any] = {
            "job": job,
            "count": len(rows),
            "title": title or str(rows[0].get("title") or ""),
        }
        if run is not None:
            # 下载产物要等任务成功才存在，所以这里只是派一条线程盯它。
            out["pipeline"] = self.pipelines.start_for_download(
                job["id"],
                steps=items,
                mode_id=mode_id,
                out_dir=resolved_out_dir,
                pipeline_id=pipeline_id,
                title=title or collection_title or "下载后处理",
                collection_title=collection_title,
            )
        return out

    def download_backends(self) -> dict[str, Any]:
        """两个下载后端的状态（P1-08：设置页要显示 BBDown 有没有）。

        探测只回答"能不能找到"，不真起进程——设置页每切一次分区都调它，
        起子进程太贵。真跑的时候找不到会抛 ``DEPENDENCY_MISSING``。
        """
        cfg = self.cfg.download
        data_dir = self._data_dir()
        bbdown = downloader_mod.bbdown_info(cfg.bbdown_path, managed_dir=data_dir)
        return {
            "default": str(cfg.backend or "ytdlp"),
            "ytdlp": downloader_mod.ytdlp_info(cfg.yt_dlp_path),
            "bbdown": bbdown,
            "bbdown_managed": bbdown_installer_mod.managed_info(data_dir),
        }

    def download_bbdown_install(self, force: bool = False) -> dict[str, Any]:
        """后台一键下载安装官方托管 BBDown（D7）。不阻塞 RPC，进度走 job 事件。

        连点/重入时若已有 queued 或 running 的同类型任务，直接复用而不重复入队。
        """
        for row in self.jobs.list(limit=100):
            if row.get("type") == "bbdown.install" and str(row.get("status")) in (
                "queued",
                "running",
            ):
                job_id = str(row.get("id") or "")
                if job_id:
                    return {"job": row, "job_id": job_id}
        job = self.jobs.submit("bbdown.install", None, {"force": bool(force)})
        return {"job": job, "job_id": job["id"]}

    def _bbdown_install_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        """在后台任务里执行 BBDown 下载安装，代理取 ``download.proxy``。"""
        ctx.check_cancel()
        proxy = str(getattr(self.cfg.download, "proxy", "") or "")

        def progress(*args: Any) -> None:
            ratio = float(args[0]) if args else 0.5
            stage = str(args[1]) if len(args) > 1 and args[1] else "下载安装 BBDown"
            ctx.progress(max(0.0, min(1.0, ratio)), stage=stage)

        result = bbdown_installer_mod.install_bbdown(
            self._data_dir(),
            proxy=proxy,
            force=bool(payload.get("force")),
            progress=progress,
            cancel=ctx.should_cancel,
        )
        ctx.progress(1.0, stage="BBDown 已就绪")
        self.events.emit_now(
            "download.backends.changed",
            {
                "found": True,
                "version": str(result.get("version") or ""),
                "path": str(result.get("path") or ""),
            },
        )
        return dict(result)

    def download_retry_failed(self, id: str, backend: str = "") -> dict[str, Any]:
        """只重跑失败项。失败项从父任务的 result 里捞，不重下已经成功的。

        ``backend="bbdown"`` 是 P1-08 的兜底入口：用户在失败项上点一下才走 BBDown，
        这里**不会**因为"yt-dlp 失败了"就自动换后端。
        """
        backend = str(backend or "").strip().lower()
        if backend and backend not in BACKENDS:
            raise WBError(
                "VALIDATION",
                "下载后端只能是 ytdlp 或 bbdown",
                backend,
                msg_code="err.DOWNLOAD_BACKEND_INVALID",
            )
        job = self.jobs.get(id)
        result = job.get("result") or {}
        if isinstance(result, str):
            try:
                result = json.loads(result)
            except ValueError:
                result = {}
        todo = failed_items(result if isinstance(result, dict) else {})
        if not todo:
            raise WBError("CONFLICT", "这个任务没有失败项")
        payload = job.get("payload") or {}
        if isinstance(payload, str):
            try:
                payload = json.loads(payload)
            except ValueError:
                payload = {}
        # D3：原下载批次若挂在处理模式流水线上，重试成功后接着原模式跑。
        old_pipeline_id = str(payload.get("pipeline_id") or "").strip()
        old_pipeline_payload: dict[str, Any] = {}
        if old_pipeline_id:
            try:
                old_pipeline = self.jobs.get(old_pipeline_id) or {}
            except Exception:  # noqa: BLE001 - 原流水线读不到就当没有
                old_pipeline = {}
            raw_old_payload = old_pipeline.get("payload") or {}
            if isinstance(raw_old_payload, str):
                try:
                    raw_old_payload = json.loads(raw_old_payload)
                except ValueError:
                    raw_old_payload = {}
            if isinstance(raw_old_payload, dict):
                old_pipeline_payload = raw_old_payload
        retry_steps = list(old_pipeline_payload.get("steps") or [])
        retry_mode_id = str(old_pipeline_payload.get("mode_id") or "")
        retry_out_dir = str(old_pipeline_payload.get("out_dir") or "")
        retry_run = None
        if retry_steps:
            retry_run = self.pipelines.create_pipeline(
                mode_id=retry_mode_id,
                source_kind="download",
                title=str(old_pipeline_payload.get("title") or ""),
                collection_title=str(
                    old_pipeline_payload.get("collection_title")
                    or payload.get("collection_title")
                    or ""
                ),
                out_dir=retry_out_dir,
                steps=retry_steps,
            )
        with self.jobs.bind_pipeline(retry_run.pipeline_id if retry_run is not None else ""):
            new_job = self.jobs.submit(
                BATCH_TYPE,
                None,
                {
                    "items": todo,
                    "quality": payload.get("quality", "1080P"),
                    "up_name": payload.get("up_name", ""),
                    "collection_title": payload.get("collection_title", ""),
                    "page_count": len(todo),
                    "backend": backend or str(payload.get("backend") or ""),
                    "use_auto_subtitle": bool(payload.get("use_auto_subtitle")),
                },
            )
        out: dict[str, Any] = {"job": new_job, "count": len(todo)}
        if retry_run is not None:
            out["pipeline"] = self.pipelines.start_for_download(
                new_job["id"],
                steps=retry_steps,
                mode_id=retry_mode_id,
                out_dir=retry_out_dir,
                pipeline_id=retry_run.pipeline_id,
                title=str(old_pipeline_payload.get("title") or ""),
                collection_title=str(
                    old_pipeline_payload.get("collection_title")
                    or payload.get("collection_title")
                    or ""
                ),
            )
        return out

    def import_local(
        self,
        paths: list[str] | None = None,
        recursive: bool = True,
        mode_id: str = "",
        steps: list[dict[str, Any]] | None = None,
        out_dir: str = "",
    ) -> dict[str, Any]:
        """本地导入。跑在 RPC 线程里：只建库记录，慢的是抽帧，失败也不影响入库。"""
        picked = [str(p) for p in (paths or []) if str(p).strip()]
        if not picked:
            raise WBError(
                "VALIDATION", "没有选择文件或文件夹", msg_code="err.IMPORT_PATHS_REQUIRED"
            )
        resolved_out_dir = (
            str(self._resolve_manual_out_dir(out_dir)) if str(out_dir or "").strip() else ""
        )
        out = import_videos(
            picked,
            media_root=self.cfg.media_root,
            repo=self.repo,
            prober=self._probe,
            thumbs=self._thumb,
            make_thumbs=True,
            recursive=recursive,
        )
        items = (
            self.pipelines.resolve_steps(steps, mode_id)
            if steps or str(mode_id or "").strip()
            else []
        )
        ids = [
            str(item.get("project_id") or "")
            for item in (out.get("imported") or [])
            if str(item.get("project_id") or "")
        ]
        if items and ids:
            # 先建父任务再派子任务：顺序反了折叠栏会先闪一张孤立卡片。
            run = self.pipelines.create_pipeline(
                mode_id=mode_id,
                source_kind="local",
                title=self._pipeline_title_for(ids),
                out_dir=resolved_out_dir,
                steps=items,
                project_ids=ids,
            )
            out["pipeline"] = self.pipelines.start_for_projects(
                ids,
                steps=items,
                mode_id=mode_id,
                out_dir=resolved_out_dir,
                pipeline_id=run.pipeline_id if run is not None else "",
                source_kind="local",
            )
        return out

    # ------------------------------------------------------- FS 拖拽探测

    def fs_probe_drop(self, paths: list[str] | None = None) -> dict[str, Any]:
        """拖拽探测（D14 §14.1）：把拖进来的路径摊平成"有什么文件、各是什么类"。

        语义唯一实现在 ``core/importer.py:probe_drop``，这里只做**参数校验 + 委托**，
        不重复一遍分类逻辑（两处口径就是两套真相）。只读、幂等、不抛：
        「拖到一半文件被删掉」是正常用户场景，记进 ``rejected`` 就够。

        空列表按参数错误回报——那不是"什么都没拖进来所以成功"，而是调用方没拿到路径，
        继续往下走只会在 UI 上表现为"拖了没反应"。
        """
        picked = paths if isinstance(paths, list) else []
        if not picked:
            raise WBError("VALIDATION", "没有拖入任何路径", msg_code="err.IMPORT_PATHS_REQUIRED")
        if len(picked) > MAX_DROP_PATHS:
            raise WBError(
                "VALIDATION", f"一次最多 {MAX_DROP_PATHS} 条路径，请分批拖入", str(len(picked))
            )
        cleaned: list[str] = []
        for item in picked:
            if not isinstance(item, str):
                raise WBError("VALIDATION", "参数不合法：paths 必须是字符串数组")
            if item.strip():
                cleaned.append(item)
        if not cleaned:
            raise WBError("VALIDATION", "没有拖入任何路径", msg_code="err.IMPORT_PATHS_REQUIRED")
        return probe_drop_core(cleaned)

    def _pipeline_title_for(self, project_ids: list[str]) -> str:
        """流水线父卡的标题：多集要说清是「哪一批」，而不是只报第一集。

        一次导入 20 集时，父卡写着「第 1 集的名字」，用户会以为这条流水线
        只管那一集；折叠栏一收，19 集全在下面看不见。
        """
        ids = [str(pid) for pid in (project_ids or []) if str(pid).strip()]
        if not ids:
            return ""
        first = self.pipelines._project_title(ids[0], 0)
        if len(ids) == 1:
            return first
        return f"{first} 等 {len(ids)} 集"

    # ------------------------------------------------------- 转录

    def transcribe_start(
        self,
        project_ids: list[str] | None = None,
        model: str = "",
        language: str = "",
        device: str = "",
        compute_type: str = "",
        vad: bool | None = None,
        word_timestamps: bool | None = None,
        engine: str = "",
        hotwords: list[str] | str | None = None,
        force: bool = False,
    ) -> dict[str, Any]:
        """一个项目一个任务。

        不给"批量父任务"的理由：转录是串行的（一份显存），父任务除了把进度加起来
        没有任何作用，反而多一层失败传递。界面上按项目看进度更直接。
        """
        ids = [str(p) for p in (project_ids or []) if str(p).strip()]
        if not ids:
            raise WBError(
                "VALIDATION", "请先选择要转录的项目", msg_code="err.TRANSCRIBE_SELECT_PROJECT"
            )
        # 引擎与热词在**入队之前**挡下来。放进 payload 再让 handler 报错的代价是：
        # 用户拿到一条 PROCESS_FAILED 的"假失败"（看起来像识别崩了），而真正的错
        # 只是一个拼错的引擎名；批量选十个项目就是十条假失败。
        engine_name = str(engine or "").strip().lower()
        if engine_name and engine_name not in ASR_ENGINES:
            raise WBError(
                "VALIDATION",
                f"不支持的语音引擎：{engine}",
                "可用引擎：" + "、".join(ASR_ENGINES),
                msg_code="err.TRANSCRIBE_ENGINE",
            )
        # 热词上限只有一份判据（config.check_hotwords）。**不截断**：第 51 条被
        # 静默吞掉，用户看到的是"我加的词没生效"，而不是"我加多了"。
        checked_hotwords = None if hotwords is None else check_hotwords(hotwords)
        # 设备只认设置里的单键开关：请求里带的 auto/cuda 都按当前机器重新解析，
        # 避免换机器后老请求仍硬闯加速（没装底座时子进程会直接崩）。
        # 取值域现在只有 auto / cpu —— 引擎自己读底座状态决定走 Vulkan 还是 CPU。
        effective_device = resolve_transcribe_device(
            str(self.cfg.transcribe.device or device or "auto"),
            has_nvidia=bool(detect_nvidia_cuda(self.cfg.models_root).get("has_nvidia")),
        )
        payload_base: dict[str, Any] = {
            "model": model or "",
            "language": language or "",
            "device": effective_device,
            "compute_type": compute_type or "",
        }
        # 引擎与热词只进这一次的 payload，**绝不写 self.cfg.transcribe**：
        # "这一次换引擎试试"如果顺手改了默认，用户下次转录会莫名其妙换引擎。
        if engine_name:
            payload_base["engine"] = engine_name
        if checked_hotwords is not None:
            payload_base["hotwords"] = checked_hotwords
        if vad is not None:
            payload_base["vad"] = bool(vad)
        if word_timestamps is not None:
            payload_base["word_timestamps"] = bool(word_timestamps)
        if force:
            payload_base["force"] = True

        jobs: list[dict[str, Any]] = []
        skipped: list[dict[str, str]] = []
        for pid in ids:
            project = self.repo.project_get(pid)
            if not project:
                skipped.append({"project_id": pid, "reason": "项目不存在"})
                continue
            if project.get("status") == "downloading":
                skipped.append({"project_id": pid, "reason": "还在下载"})
                continue
            jobs.append(self.jobs.submit("transcribe", pid, {**payload_base, "project_id": pid}))
        if not jobs:
            reason = skipped[0]["reason"] if skipped else "没有可转录的项目"
            raise WBError("CONFLICT", reason)
        return {"jobs": jobs, "count": len(jobs), "skipped": skipped}

    def transcribe_cancel(self, id: str) -> dict[str, Any]:
        """取消转录。真正的杀进程发生在 handler 的 cancel 检查里（taskkill 进程树）。"""
        return self.jobs.cancel(id)

    def transcribe_models(self, engine: str = "") -> dict[str, Any]:
        """模型清单。engine 非空时只列该引擎的行（前端切引擎标签页用）。"""
        current = str(self.cfg.transcribe.model or models_mod.DEFAULT_MODEL)
        items = models_mod.list_status(self.cfg.models_root, engine)
        configured_engine = str(self.cfg.transcribe.engine or "faster-whisper")
        # current 必须是"在这个清单里真存在"的那个：切到 parakeet 标签页时，
        # 配置里的 large-v3-turbo 不在筛选结果里，直接回报它会让前端高亮一个不存在的行。
        names = {i["name"] for i in items}
        if current not in names:
            current = models_mod.DEFAULT_MODEL if models_mod.DEFAULT_MODEL in names else ""
        return {
            "items": items,
            "current": current,
            "models_root": self.cfg.models_root,
            "engine": configured_engine,
            "engine_filter": str(engine or ""),
            "engines": list(ASR_ENGINES),
            "downloaded_engines": sorted(models_mod.downloaded_engines(self.cfg.models_root)),
            "hotwords": list(self.cfg.transcribe.hotwords or []),
            # Phase 4A 附加键：auto 路由要用的语种识别模型在不在。
            # 前端据此决定要不要提示「下载后 auto 更准」；**不改 items 清单**，
            # LID 是伴生组件（COMPONENT_SPECS），混进模型清单会让用户以为
            # 那是个能单独选的转录引擎。
            "lid_downloaded": self._lid_downloaded(),
        }

    def _lid_downloaded(self) -> bool:
        """语种识别权重齐了没有。

        **判据收归 ``lid.resolve_lid_model``。** 旧写法只认专用的
        ``lid-whisper-tiny`` 组件，于是「本地已经有 Whisper ``base``」的机器被判成
        「LID 未就绪」——界面提示去下 100 MB 专用权重，而那份权重做的是同一件事。
        D3.1 第 4 条定的是：本地有 ``base`` 或 ``lid-whisper-tiny`` 任一即可。

        单独一层是为了让 `transcribe_models` 保持纯只读：解析不出来就报 False，
        不抛——一个附加键不该把整份模型清单带崩。
        """
        try:
            from video_workbench.workers.asr_engines import lid

            return bool(lid.resolve_lid_model(self.cfg.models_root))
        except Exception:  # noqa: BLE001
            return False

    def transcribe_languages(self) -> dict[str, Any]:
        """源语言选项。弹窗与设置页共用这一份，别在前端手抄 100 个码。"""
        try:
            current = languages.normalize(self.cfg.transcribe.language)
        except WBError:
            # 老版本可能把 "zh-CN" 之类的坏值写进了配置。列个清单不该因此报错，
            # 静默降级成"自动检测"，真正的拦截在 transcribe.start 那侧。
            current = ""
        data = languages.catalog()
        return {
            "common": data["common"],
            "all": data["all"],
            "current": current,
            "count": len(languages.CODES),
        }

    def transcribe_model_download(self, name: str = "") -> dict[str, Any]:
        """下载模型。**权重齐了但底座没装时仍要提交 job。**

        ``model.download`` 这个 job 是「下模型 + 顺手把底座装上」二合一（首启向导
        里已经没有独立的安装底座一步了，见 ``_model_download_job``）。所以判「能不
        能空返」必须同时满足两件事：权重在盘上、**底座也就绪**。

        只看权重会漏掉一整类机器：模型是本地导入的（``transcribe.model.import``
        只拷权重，不碰底座），用户点「下载模型」得到「已下载」的空返，然后点转录
        撞上「底座未安装」——而按钮上写的就是下载，他没有任何理由怀疑是底座。
        """
        target = name or str(self.cfg.transcribe.model or models_mod.DEFAULT_MODEL)
        found = models_mod.spec(target)
        downloaded = models_mod.is_downloaded(self.cfg.models_root, found.name)
        if downloaded and bool(self._runtime_status().get("ready")):
            return {"job": None, "downloaded": True, "name": found.name}
        job = self.jobs.submit("model.download", None, {"name": found.name})
        return {"job": job, "downloaded": downloaded, "name": found.name}

    def transcribe_model_remove(self, name: str = "") -> dict[str, Any]:
        if not name:
            raise WBError("VALIDATION", "请指定要删除的模型", msg_code="err.MODEL_DELETE_REQUIRED")
        return models_mod.remove(self.cfg.models_root, name)

    # ----------------------------------------------- 转录硬件

    def transcribe_hardware(self) -> dict[str, Any]:
        """当前机器的转录硬件体检。

        只读：读底座状态文件 + 缓存里的显卡读数，**不下载、不探活、不改配置**，
        设置页可以随时反复调用。

        旧键全部保留（``has_nvidia`` / ``cuda_ready`` / ``gpu_name`` / ``reason`` /
        ``configured`` / ``effective`` / ``cpu_threads``），语义换成「有没有能加速的
        显卡」「底座装没装」。新增的 8 个键是 additive：底座版本/变体/可用性、
        显卡清单、熔断状态、首次预热标记、下载源。
        """
        probe = detect_nvidia_cuda(self.cfg.models_root)
        configured = str(self.cfg.transcribe.device or "auto")
        status = self._runtime_status()
        ready = bool(status.get("ready"))
        active_variant = str(status.get("active_variant") or "none")
        unhealthy = bool(status.get("vulkan_unhealthy"))
        # ``backend_mode`` 三态必须与 ``resources.detect_asr_hardware`` 的
        # ``cuda_ready`` 同一判据：就绪 + 活跃变体是 vulkan + 未熔断才算 ``vulkan``。
        # 两处判据分开写的后果是设置页说「vulkan」而底栏说「cpu」。
        vulkan_live = bool(ready and active_variant == "vulkan" and not unhealthy)
        return {
            "has_nvidia": bool(probe.get("has_nvidia")),
            "cuda_ready": bool(probe.get("cuda_ready")),
            "configured": configured,
            "effective": resolve_transcribe_device(
                configured, has_nvidia=bool(probe.get("has_nvidia"))
            ),
            "gpu_name": str(probe.get("gpu_name") or ""),
            "cpu_threads": int(probe.get("cpu_threads") or 0),
            "reason": str(probe.get("reason") or ""),
            # ---- additive（Batch 3）：底座状态 ----
            "runtime_version": str(status.get("version") or ""),
            "runtime_repo": str(status.get("repo") or ""),
            "runtime_ready": bool(status.get("ready")),
            "runtime_active_variant": str(status.get("active_variant") or "none"),
            "runtime_installed": dict(status.get("installed") or {}),
            "gpu_devices": list(status.get("gpu_devices") or []),
            "vulkan_unhealthy": unhealthy,
            "vulkan_unhealthy_reason": str(status.get("vulkan_unhealthy_reason") or ""),
            # ---- additive（Batch 3 复审）：Batch 4 前端要消费的四个规格键 ----
            "runtime_variant": active_variant,
            "vulkan_gpus": list(status.get("gpu_devices") or []),
            "backend_mode": "vulkan" if vulkan_live else ("cpu" if ready else "none"),
            "needs_warmup_hint": bool(vulkan_live and not status.get("first_vulkan_warmup_done")),
        }

    # ----------------------------------------------- 底座（CrispASR runtime）

    def _runtime_status(self) -> dict[str, Any]:
        """底座状态。**读不到就给空 dict**——设置页不该因为一个状态文件坏了打不开。

        单独一层是为了让所有调用点共用同一份容错，而不是各自 try/except 一遍。
        """
        try:
            return dict(crispasr_runtime_mod.runtime_status(self.cfg.models_root))
        except Exception:  # noqa: BLE001
            return {}

    def transcribe_runtime_status(self) -> dict[str, Any]:
        """底座状态全量（含下载源），设置页「推理底座」那一栏直接吃这个。

        ``urls`` 是**候选下载源**，不是已经下过什么：界面拿它显示「从哪下」，
        排障时用户能一眼看出镜像有没有生效。
        """
        status = self._runtime_status()
        urls: dict[str, list[str]] = {}
        for variant in ("vulkan", "cpu"):
            try:
                urls[variant] = list(crispasr_runtime_mod.runtime_urls(variant))
            except Exception:  # noqa: BLE001
                urls[variant] = []
        status["urls"] = urls
        return status

    def transcribe_runtime_install(
        self, variant: str = "auto", force: bool = False
    ) -> dict[str, Any]:
        """装底座。**不在 RPC 里同步装**：要下 36.4 MB 再解压探活，阻塞会让界面以为卡死。

        已在装的返回同一个 job，不重复起：连点两次「安装」不该下两遍。

        **「已就绪」的判据按变体分开，不能一律看 ``ready``。** 旧写法是
        ``if ready: return job=None``，于是两种真实场景被误拦成空返：

        * 已装 ``vulkan`` 的用户点「安装 CPU 底座」（``variant="cpu"``）——他要的是
          另一个变体，``ready`` 只回答「有没有任何一个变体」，答非所问；
        * Vulkan 熔断降级到 CPU 后（``ready=True``，因为 CPU 能用），用户更新驱动
          点「重装 Vulkan」——``usable["vulkan"]`` 已被熔断置 False，必须真装。

        所以：``auto`` 看 ``ready``；具名变体看 ``usable[wanted]``。``force`` 一律
        穿透——那是用户显式说的「我知道它装了，重装」。
        """
        wanted = str(variant or "auto").strip().lower()
        if wanted not in ("auto", "vulkan", "cpu", "cpu-legacy"):
            raise WBError(
                "VALIDATION",
                f"未知的底座变体：{wanted}",
                "可用：auto / vulkan / cpu / cpu-legacy",
                msg_code="err.RUNTIME_VARIANT",
            )
        status = self._runtime_status()
        if wanted == "auto":
            already = bool(status.get("ready"))
        else:
            already = bool((status.get("usable") or {}).get(wanted))
        if already and not force:
            return {"job": None, "ready": True, "variant": wanted}
        job = self.jobs.submit("runtime.install", None, {"variant": wanted, "force": bool(force)})
        return {"job": job, "ready": False, "variant": wanted}

    def transcribe_runtime_import(self, path: str = "", variant: str = "auto") -> dict[str, Any]:
        """离线导入底座 ``.zip``（强墙/无网环境的兜底）。

        同步执行：本地文件解压是秒级的，没必要为它排一条 job。``variant="auto"``
        按 SHA256 认包——用户手动下载后重命名是常态。
        """
        if not str(path or "").strip():
            raise WBError(
                "VALIDATION",
                "请指定底座压缩包路径",
                msg_code="err.RUNTIME_ZIP_REQUIRED",
            )
        result = crispasr_runtime_mod.import_runtime_zip(
            self.cfg.models_root, path, variant=str(variant or "auto")
        )
        # 离线导入同样是一次「底座落盘」，硬件缓存必须跟着失效。
        resources_mod.invalidate_hardware_cache(self.cfg.models_root)
        return result

    def transcribe_model_import(self, path: str = "", name: str = "auto") -> dict[str, Any]:
        """手动导入单个权重文件。按 SHA256 认件，不按文件名。

        同步执行：一个 GGUF 最大也就 2 GB 上下，拷贝 + 校验在本地是秒级到十几秒。
        失败抛 ``VALIDATION`` 且**不落盘**——宁可让用户重下，也不在他目录里留一个
        「看起来下好了」的坏文件。
        """
        if not str(path or "").strip():
            raise WBError(
                "VALIDATION",
                "请指定要导入的模型文件",
                msg_code="err.MODEL_FILE_REQUIRED",
            )
        return models_mod.import_local_model(self.cfg.models_root, path, name=str(name or "auto"))

    def transcribe_legacy_scan(self) -> dict[str, Any]:
        """只读扫描旧版残留目录（faster-whisper / sherpa / Qwen3 那几套）。

        **只认登记过的那六个名字**，不递归、不按体积猜、不扫用户的其它目录。
        """
        try:
            return models_mod.scan_legacy_models(self.cfg.models_root)
        except Exception as exc:  # noqa: BLE001
            return {
                "has_legacy": False,
                "total_bytes": 0,
                "total_label": "",
                "items": [],
                "error": str(exc),
            }

    def transcribe_legacy_clean(self, confirmed: bool = False) -> dict[str, Any]:
        """删除旧版残留目录。**只删 ``scan_legacy_models`` 实读到的那几项。**

        每删一个都先重扫一次：用户可能在确认对话框开着的时候自己动了手，也可能有
        别的进程正在往里写。``crispasr/`` 与 ``runtimes/`` 永不删。

        **``confirmed`` 必为真才动手。** 这是不可撤销的磁盘删除（旧目录加起来可能
        上 GB），与 ``publish.do`` 同一个闸门形状：裸调一律 ``VALIDATION``，让
        「忘了勾」变成一次可恢复的拒绝。
        """
        if not confirmed:
            raise WBError(
                "VALIDATION",
                "请先确认后再清理旧版语音引擎残留文件",
                msg_code="err.LEGACY_CLEAN_CONFIRM",
            )
        return models_mod.clean_legacy_models(self.cfg.models_root)

    def transcribe_cuda_install(self) -> dict[str, Any]:
        """**旧名薄转发**：装 CrispASR 推理底座（原「一键安装 CUDA 运行库」）。

        名字留着是因为桌面壳与首启向导按它调用；语义已经换成「装底座」——底座自带
        ``ggml-vulkan.dll``，显卡走 Vulkan，不再需要单独下载 cuBLAS / cuDNN。

        不在 RPC 里同步装：要下 36.4 MB 再解压探活，阻塞会让界面以为卡死。
        """
        return self.transcribe_runtime_install("auto")

    # ------------------------------------------------------- 波形

    def audio_peaks(self, project_id: str = "", refresh: bool = False) -> dict[str, Any]:
        """给编辑器画布用的峰值包络。失败返回空列表 + error，不抛。

        取媒体按 source → audio → proxy 的顺序回退：原片被移走/清理后，只要
        转录抽出的音频或代理还在，波形就不该整条消失。
        """
        if not project_id:
            raise WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        project = self.repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "项目不存在", msg_code="err.PROJECT_NOT_FOUND")
        root = Path(str(project.get("root_dir") or ""))
        assets = self.repo.asset_list(project_id)
        selected: dict[str, Any] = {}
        media: Path | None = None
        for kind in ("source", "audio", "proxy"):
            for asset in assets:
                if asset.get("kind") != kind:
                    continue
                candidate = Path(str(asset.get("path") or ""))
                if candidate.is_file():
                    selected, media = asset, candidate
                    break
            if media is not None:
                break
        if media is None:
            proxy_path = str(self._proxy.status(project_id).get("proxy_path") or "")
            if proxy_path and Path(proxy_path).is_file():
                media = Path(proxy_path)
                selected = {"path": proxy_path}
        # 时长只存在于 wb_asset.duration_ms（wb_project 没有这一列）；
        # 读错了整条波形就退化成"时长 0"，播放头拖不动。
        duration_ms = int(selected.get("duration_ms") or 0)
        if duration_ms == 0 and media is not None:
            try:
                info = self._media_info(str(media))
            except (WBError, OSError, ValueError):
                info = None
            duration_ms = int(getattr(info, "duration_ms", 0) or 0)
        if media is None:
            return {
                "project_id": project_id,
                "peaks": [],
                "buckets": waveform.BUCKETS,
                "duration_ms": duration_ms,
                "cached": False,
                "error": "找不到源文件",
            }
        return {
            "project_id": project_id,
            **waveform.get_peaks(
                root,
                media,
                ffmpeg_bin=self._ffmpeg.ffmpeg,
                refresh=refresh,
                duration_ms=duration_ms,
            ),
        }

    # ------------------------------------------------------- 字幕编辑

    def subtitle_get(self, project_id: str = "") -> dict[str, Any]:
        """一次给全：段、质检、统计。编辑器首屏只发一个请求。"""
        if not project_id:
            raise WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        project = self.repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "项目不存在", msg_code="err.PROJECT_NOT_FOUND")
        row = self.repo.transcript_get(project_id) or {}
        segments = subtitles.normalize(row.get("segments") or [])
        translations: list[dict[str, str]] = []
        seen_langs: set[str] = set()
        for r in self.repo.subtitle_list(project_id):
            if r.get("kind") != "translation":
                continue
            lang = str(r.get("language") or "").strip()
            if not lang or lang in seen_langs:
                continue
            seen_langs.add(lang)
            translations.append(
                {
                    "language": lang,
                    "status": str(r.get("status") or "draft"),
                }
            )
        source = next(
            (a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"), {}
        )
        return {
            "cleared": False,
            "project_id": project_id,
            "title": project.get("title"),
            # 字幕台要一次 RPC 就拿齐视频预览路径与时长：source_path 为空时
            # 前端退回 library.get 的资产列表；duration_ms 供播放器显示总长。
            "source_path": self._source_file_or_empty(project_id),
            "duration_ms": int(source.get("duration_ms") or 0),
            "has_transcript": bool(row),
            "language": row.get("language") or "",
            "model": row.get("model") or "",
            "segments": segments,
            "translations": translations,
            "pending_optimize": self._pending_optimize_summary(project_id, segments),
            "pending_split": self._pending_split_summary(project_id, segments),
            "qc": subtitles.qc(segments),
            "stats": subtitles.stats(segments),
        }

    def subtitle_save(
        self, project_id: str = "", segments: list[dict[str, Any]] | None = None
    ) -> dict[str, Any]:
        """整份保存。前端自动保存走这条；编辑动作走 ``subtitle.op``。

        整份保存不做语义校验，只做结构归一——它是"用户已经完成的编辑结果"的落盘
        通道，服务端再校验一遍语义只会把用户的合法状态判成错。
        """
        if not project_id:
            raise WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        items = subtitles.normalize(segments or [])
        if not items:
            raise WBError(
                "VALIDATION",
                "字幕为空，保存会把已有字幕清掉",
                msg_code="err.SUBTITLE_EMPTY",
            )
        self._store_subtitles(project_id, items)
        return {
            "project_id": project_id,
            "count": len(items),
            "qc": subtitles.qc(items),
            "stats": subtitles.stats(items),
        }

    def subtitle_op(self, project_id: str = "", op: str = "", **kw: Any) -> dict[str, Any]:
        """语义编辑：一条 RPC 表达一个编辑意图，服务端算完再返回全量结果。

        支持的操作与必填字段：

        ==================  ==========================================
        ``update``          segment_id, text
        ``split``           segment_id, at_ms
        ``merge``           segment_ids（必须是相邻段）
        ``shift``           offset_ms, segment_ids（空=整份）
        ``replace``         pattern, replacement, regex, case_sensitive
        ``delete``          segment_ids
        ``insert``          segment（含 start_ms/end_ms/text）
        ==================  ==========================================
        """
        if not project_id:
            raise WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        row = self.repo.transcript_get(project_id)
        if not row:
            raise WBError(
                "NOT_FOUND", "这条视频还没有字幕，先转录", msg_code="err.TRANSCRIPT_MISSING"
            )
        current = subtitles.normalize(row.get("segments") or [])

        try:
            hits = 0
            if op == "update":
                items = subtitles.update_text(
                    current, str(kw.get("segment_id") or ""), str(kw.get("text") or "")
                )
            elif op == "split":
                items = subtitles.split(
                    current, str(kw.get("segment_id") or ""), int(kw.get("at_ms") or 0)
                )
            elif op == "merge":
                items = subtitles.merge(current, kw.get("segment_ids") or [])
            elif op == "shift":
                items = subtitles.shift(
                    current, int(kw.get("offset_ms") or 0), kw.get("segment_ids") or None
                )
            elif op == "replace":
                items, hits = subtitles.replace_text(
                    current,
                    str(kw.get("pattern") or ""),
                    str(kw.get("replacement") or ""),
                    regex=bool(kw.get("regex")),
                    ids=kw.get("segment_ids") or None,
                    case_sensitive=kw.get("case_sensitive") is not False,
                )
            elif op == "delete":
                items = subtitles.delete(current, kw.get("segment_ids") or [])
            elif op == "insert":
                payload = dict(kw.get("segment") or {})
                if not payload.get("text"):
                    raise ValueError("新段要有文本")
                payload.setdefault("start_ms", 0)
                payload.setdefault("end_ms", int(payload["start_ms"]) + 1000)
                items = subtitles.insert(current, payload)
            else:
                raise WBError("VALIDATION", f"不认识的字幕操作：{op}")
        except KeyError as exc:
            raise WBError("NOT_FOUND", f"找不到这一段：{exc.args[0] if exc.args else ''}") from exc
        except ValueError as exc:
            raise WBError("VALIDATION", str(exc)) from exc

        self._store_subtitles(project_id, items)
        return {
            "project_id": project_id,
            "op": op,
            "hits": hits,
            "segments": items,
            "qc": subtitles.qc(items),
            "stats": subtitles.stats(items),
        }

    # ------------------------------------------------------- 字幕优化（P2-04）

    def _llm_client(self, task: str = "subtitle") -> ChatClient:
        """取模型客户端：**服务商和模型都由 ``llm.tasks.<task>`` 决定**。

        这里不再自己拼 ``client.model = override``。以前只能覆盖模型名、地址永远是
        那一家；现在取值走 ``config.resolve_task_model`` 一个入口，
        ``tasks.vision = "bigmodel/glm-4.5v"`` 才会真的打到 GLM 而不是 DeepSeek。
        """
        return ChatClient.from_config(self.cfg, task=task)

    def _llm_client_for(
        self,
        provider: str = "",
        base_url: str = "",
        api_key: str = "",
        task: str = "",
        model: str = "",
    ):
        """按界面上**当前**的地址/密钥造客户端，允许它们还没保存。

        设置页的用法是「敲完地址和密钥、还没点保存，就直接点测试连接 / 获取可用模型」。
        磁盘上的配置那会儿还是旧的（甚至是空的），所以这里把配置**拷一份**再改副本：
        既能让这次请求用上新填的值，又不会把 self.cfg 改脏——用户随后点「放弃改动」时，
        内存里的配置必须跟磁盘一致，否则界面回显与文件对不上。
        """
        base_url = (base_url or "").strip()
        api_key = (api_key or "").strip()
        if provider:
            # 指名了某一家的情形，**不许**静默退到「当前生效服务商」：
            # 用户看着「本机 gateway」这张卡点「获取可用模型」，实际却打到了另一家的地址，
            # 报出来是「被 CDN 拦了」——排查方向全错。地址空就直接说这张卡缺地址。
            card = find_provider(self.cfg.llm, provider)
            if card is None:
                raise WBError(
                    "LLM_NOT_CONFIGURED",
                    f"找不到服务商「{provider}」（可能是刚删掉还没保存）",
                    "刷新页面后重试；或先在卡片里保存这家",
                )
            if not base_url and not (card.base_url or "").strip():
                raise WBError(
                    "LLM_NOT_CONFIGURED",
                    f"「{card.name or card.id}」还没填 API 地址",
                    "填好地址和密钥再点；本机网关的地址形如 http://127.0.0.1:8080/v1",
                )
            if not api_key and not (card.api_key or "").strip():
                raise WBError(
                    "LLM_NOT_CONFIGURED",
                    f"「{card.name or card.id}」还没填 API Key",
                    "填好再点",
                )
        if not base_url and not api_key and not provider:
            client = self._llm_client(task)
            if model:
                # 只选了模型、没指名服务商：还是这条早退路径，但模型照样要换
                client.model = model
            return client
        cfg = copy.deepcopy(self.cfg)
        card = find_provider(cfg.llm, provider) if provider else None
        if card is not None:
            if base_url:
                card.base_url = base_url
            if api_key:
                card.api_key = api_key
        else:
            # 没指名哪一家：改「当前生效那张卡」+ 扁平字段两处。
            # 只改扁平字段是不够的——``resolve_task_model`` 优先用生效卡里的地址，
            # 于是「界面上填了新地址、点测试连接」实际打到的还是老地址。
            if base_url:
                cfg.llm.base_url = base_url
            if api_key:
                cfg.llm.api_key = api_key
            try:
                from video_workbench.config import resolve_task_model

                target, _ = resolve_task_model(cfg.llm, task)
                if target is not None:
                    if base_url:
                        target.base_url = base_url
                    if api_key:
                        target.api_key = api_key
            except Exception:  # noqa: BLE001 - 取不到就退回扁平字段，不因这个把请求打死
                pass
        client = ChatClient.from_config(cfg, provider=provider, task=task)
        if model:
            # 「这一次用哪个模型」是调用方的显式选择，优先级高于任务映射与默认模型
            client.model = model
        return client

    def llm_test(
        self, provider: str = "", model: str = "", base_url: str = "", api_key: str = ""
    ) -> dict[str, Any]:
        """设置页的「测试连接」。失败必须说清是没配还是连不上。

        ``provider`` 指名某张服务商卡（卡片右下角那个按钮）；留空就用当前生效那家。
        打的是这家自己的地址与密钥，不借当前生效服务商的配置——
        否则「新加的一家没填 key」会被误测成能通过。
        """
        client = self._llm_client_for(
            provider, base_url, api_key, task="" if provider else "subtitle"
        )
        if model:
            client.model = model
        # 注入的客户端不一定是 ChatClient（测试用桩、以后可能有别的实现），
        # 所以取属性一律用 getattr——直接点会撞 AttributeError，报成「内部错误」，
        # 跟真实原因（桩没有这个字段）隔着一层，最难查。
        who = str(getattr(client, "provider_name", "") or "")
        if not client.configured:
            raise WBError(
                "LLM_NOT_CONFIGURED",
                "这家服务商还没配置完整" + (f"：{who}" if who else ""),
                "在 设置 → 模型 对应的服务商卡上补齐 API 地址、密钥与模型名再来测试",
            )
        started = time.time()
        try:
            reply = client.chat(
                [
                    {"role": "system", "content": "你是一个连接测试。只回复 OK。"},
                    {"role": "user", "content": "ping"},
                ],
                temperature=0.0,
                # 推理型模型（gateway 的 auto/*、deepseek-reasoner）会先把预算花在思考上，
                # 给 8 个 token 的话正文必然是空的——「测试连接」会把好模型判成坏的。
                max_tokens=512,
            )
        except ChatError as exc:
            raise WBError(_llm_code(exc), str(exc), getattr(exc, "detail", "")) from exc
        # 「要求关思考却仍在思考」是端点不认参数，跟正文空不空无关：正文回了 OK
        # 也照样要告警，否则用户只看到「测试通过」，钱全花在思考上却没人说。
        warning = ""
        think = thinking_warning(client)
        if think:
            warning = str(think.get("message") or "")
        elif int(getattr(client, "reasoning_tokens", 0) or 0) > 0 and not (reply or "").strip():
            warning = "模型把输出预算全花在思考上了，正文为空"
        elif bool(getattr(client, "thinking_fallback", False)):
            warning = "端点不支持思维链参数，已自动回退到普通请求"
        return {
            "ok": True,
            "model": client.model,
            "base_url": client.base_url,
            # 回显服务商名：界面上「测试的是哪张卡」必须写清楚，
            # 不然多服务商之后延迟数字对不上号。
            "provider": who,
            "latency_ms": int((time.time() - started) * 1000),
            "reply": (reply or "").strip()[:40],
            # 推理型模型即使正文回了 OK，也可能把预算全烧在思考上；这三个读数是
            # 「设置页为什么显示得慢/为什么正文是空的」唯一的现场证据。
            "reasoning_tokens": int(getattr(client, "reasoning_tokens", 0) or 0),
            "thinking_protocol": str(getattr(client, "thinking_protocol", "") or ""),
            "thinking_fallback": bool(getattr(client, "thinking_fallback", False)),
            # 结构化那条（code/reasoning_tokens/message）原样给出，界面要显示细节时不用再拆字符串。
            "thinking_warning": think,
            "warning": warning,
        }

    def llm_models(
        self, provider: str = "", base_url: str = "", api_key: str = ""
    ) -> dict[str, Any]:
        """「获取可用模型」：问这家密钥能用哪些模型。

        和 ``llm.test`` 一样指名某张卡（界面上的按钮长在卡片里）。区别是
        **不需要模型名**——用户点它的时候正是还不知道有哪些模型，所以这里
        只校验地址 + 密钥，不借 ``require()``。

        码由 ``_llm_code`` 决定：``LLM_NOT_CONFIGURED`` 原样透出（界面要显示
        「这家还没填地址/密钥」），``LLM_AUTH`` / ``LLM_BAD_REQUEST`` /
        ``LLM_TIMEOUT`` / ``NETWORK`` 这几个已经分类好的也原样透出，好让界面按
        类型给不同的下一步（换密钥 / 改地址 / 等会儿再试），而不是一律「模型调用失败」。
        其余折成 ``LLM_ERROR`` + 原始文案。文案本身不丢：401 说密钥、网络说连不上。
        """
        client = self._llm_client_for(provider, base_url, api_key)
        who = str(getattr(client, "provider_name", "") or "")
        try:
            models = client.list_models()
        except ChatError as exc:
            raise WBError(_llm_code(exc), str(exc), getattr(exc, "detail", "")) from exc
        return {
            "provider": who,
            "base_url": client.base_url,
            "models": models,
            "count": len(models),
        }

    def llm_local_probe(self, ollama_url: str = "", lmstudio_url: str = "") -> dict[str, Any]:
        """本机模型探测：Ollama 与 LM Studio 同时问一遍（零 key）。

        界面上的用法是首次启动向导 / 设置页里那张「本机模型」卡片：用户没填任何
        地址密钥，程序自己去看这两家有没有在跑。语义与网络细节全在
        ``infra.llm.probe_local_models``（并发、超时、回环校验都在那边，这里只做
        编排）——两处各写一遍探测就是两套真相。

        ``ollama_url`` / ``lmstudio_url`` 是给测试注入的假端点；不传就走默认
        回环地址或 ``WB_OLLAMA_PROBE_URL`` / ``WB_LMSTUDIO_PROBE_URL``。
        **注入值同样要过回环校验**：否则这个口就成了任意地址的 SSRF 跳板。

        不抛：连不上是本机常态（用户根本没装），报 ``reachable=false`` + ``error``。
        """
        return probe_local_models(
            ollama_url=str(ollama_url or ""),
            lmstudio_url=str(lmstudio_url or ""),
            proxy=str(self.cfg.download.proxy or ""),
        )

    def _pending_optimize_summary(
        self, project_id: str, segments: list[dict[str, Any]]
    ) -> dict[str, Any] | None:
        """找最近一次尚未应用/忽略的成功优化任务，返回轻量摘要（不塞全量 diff）。"""
        if not segments:
            return None
        jobs = self.repo.job_list(statuses=("succeeded",), limit=20, project_id=project_id)
        # 重试子任务的 result 带 merged_into（改动已并回原任务），它自己不是
        # 「待应用的那一份」：摘要要指向原任务，否则重试之后这里会指向一个空壳。
        hit = next(
            (
                j
                for j in jobs
                if j.get("type") == "subtitle.optimize"
                and not (isinstance(j.get("result"), dict) and j["result"].get("merged_into"))
            ),
            None,
        )
        if not hit:
            return None
        res = hit.get("result")
        if not isinstance(res, dict):
            return None
        if res.get("applied_at") or res.get("dismissed_at") or res.get("auto_applied"):
            return None
        changes = res.get("changes")
        if not isinstance(changes, list) or not changes:
            return None
        seg_map = {str(seg.get("id")): str(seg.get("text") or "").strip() for seg in segments}
        applicable = 0
        for item in changes:
            if not isinstance(item, dict):
                continue
            sid = str(item.get("id") or "")
            if sid not in seg_map:
                continue
            before = str(item.get("before") or "").strip()
            if not before or seg_map[sid] == before:
                applicable += 1
        if applicable == 0:
            return None
        failed = res.get("failed") if isinstance(res.get("failed"), list) else []
        return {
            "job_id": str(hit.get("id") or ""),
            "model": str(res.get("model") or ""),
            "changed": len(changes),
            "applicable": applicable,
            "stale": len(changes) - applicable,
            "failed": failed,
            "failed_count": len(failed),
            "finished_at": str(hit.get("finished_at") or ""),
        }

    def _pending_split_summary(
        self, project_id: str, segments: list[dict[str, Any]]
    ) -> dict[str, Any] | None:
        """找最近一次尚未应用/忽略的断句任务，返回轻量摘要（不塞全量分段）。"""
        if not segments:
            return None
        jobs = self.repo.job_list(statuses=("succeeded",), limit=20, project_id=project_id)
        hit = next((j for j in jobs if j.get("type") == "subtitle.split"), None)
        if not hit:
            return None
        res = hit.get("result")
        if not isinstance(res, dict):
            return None
        if (
            res.get("skipped")
            or res.get("applied_at")
            or res.get("dismissed_at")
            or res.get("auto_applied")
        ):
            return None
        produced = res.get("segments")
        if not isinstance(produced, list) or not produced:
            return None
        before_count = int(res.get("before_count") or 0)
        stale = 1 if before_count and len(segments) != before_count else 0
        failed = res.get("failed") if isinstance(res.get("failed"), list) else []
        return {
            "job_id": str(hit.get("id") or ""),
            "model": str(res.get("model") or ""),
            "before_count": before_count,
            "after_count": int(res.get("after_count") or len(produced)),
            "long_before": int(res.get("long_before") or 0),
            "long_after": int(res.get("long_after") or 0),
            "estimated_timestamps": bool(res.get("estimated_timestamps")),
            "failed_count": len(failed),
            "stale": stale,
            "finished_at": str(hit.get("finished_at") or ""),
        }

    def subtitle_optimize(
        self,
        project_id: str = "",
        batch_size: int = 0,
        segment_ids: list[str] | None = None,
        auto_apply: bool | None = None,
        extra_context: str = "",
        retry_job_id: str = "",
    ) -> dict[str, Any]:
        """提交一次优化任务。``require()`` 放在提交前——没配好就别建一个注定失败的任务。"""
        if not project_id:
            raise WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        row = self.repo.transcript_get(project_id)
        if not row:
            raise WBError(
                "NOT_FOUND", "这条视频还没有字幕，先转录", msg_code="err.TRANSCRIPT_MISSING"
            )
        client = self._llm_client("refine")
        if not client.configured:
            raise WBError(
                "LLM_NOT_CONFIGURED",
                "还没有配置大模型",
                "在 设置 → AI 里填好 base_url / api_key / model 再来优化",
            )
        items = subtitles.normalize(row.get("segments") or [])
        picked = [str(i) for i in (segment_ids or []) if str(i).strip()]
        if picked:
            wanted = set(picked)
            items = [seg for seg in items if str(seg.get("id")) in wanted]
        retry_ids: list[str] = []
        if retry_job_id:
            prev = self.repo.job_get(str(retry_job_id))
            if not prev:
                raise WBError("NOT_FOUND", "找不到要重试的优化任务")
            if (
                prev.get("type") != "subtitle.optimize"
                or str(prev.get("project_id") or "") != project_id
            ):
                raise WBError("VALIDATION", "这条优化任务不属于当前视频")
            prev_res = prev.get("result") if isinstance(prev.get("result"), dict) else {}
            for item in prev_res.get("failed") or []:
                if isinstance(item, dict):
                    retry_ids.extend(str(i) for i in (item.get("ids") or []) if str(i).strip())
            if not retry_ids:
                raise WBError("VALIDATION", "上次没有失败的批次，不用重试")
            wanted_retry = set(retry_ids)
            items = [seg for seg in items if str(seg.get("id")) in wanted_retry]
            picked = [i for i in picked if i in wanted_retry] or sorted(wanted_retry)
        if not items:
            raise WBError("VALIDATION", "没有可优化的字幕")
        effective_auto = (
            bool(getattr(self.cfg.subtitle, "optimize_auto_apply", False))
            if auto_apply is None
            else bool(auto_apply)
        )
        execution = self._subtitle_execution("refine")
        effective_batch = max(
            1,
            min(
                80,
                int(
                    batch_size or execution.get("optimize_batch_size") or subtitle_llm.DEFAULT_BATCH
                ),
            ),
        )
        job = self.jobs.submit(
            "subtitle.optimize",
            project_id,
            {
                "project_id": project_id,
                "batch_size": effective_batch,
                "segment_ids": picked,
                "model": client.model,
                "auto_apply": effective_auto,
                "extra_context": str(extra_context or "").strip(),
                "retry_job_id": str(retry_job_id or ""),
                "retry_ids": retry_ids,
                "concurrency": int(execution.get("concurrency") or 3),
                "json_mode": bool(execution.get("json_mode")),
            },
            pool="heavy" if execution.get("local_gpu") else None,
        )
        return {"job": job, "segments": len(items), "model": client.model}

    def _optimize_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        """跑 LLM 优化，把结果放进 job.result。默认不改库；开启 auto_apply 时自动落库并留快照。"""
        project_id = str(payload.get("project_id") or "")
        row = self.repo.transcript_get(project_id)
        if not row:
            raise WBError("NOT_FOUND", "这条视频还没有字幕", msg_code="err.TRANSCRIPT_MISSING")
        items = subtitles.normalize(row.get("segments") or [])
        picked = [str(i) for i in (payload.get("segment_ids") or []) if str(i)]
        if picked:
            wanted = set(picked)
            items = [seg for seg in items if str(seg.get("id")) in wanted]

        client = self._llm_client("refine")
        ctx.log(f"用 {client.model} 优化 {len(items)} 段字幕")
        reference, cache = self._subtitle_reference(
            project_id, items, client, extra_context=str(payload.get("extra_context") or "")
        )

        def on_progress(done: int, total: int) -> None:
            ctx.progress(min(1.0, done / total) if total else 0.0, stage=f"优化中 {done}/{total}")

        # 上限跟 subtitle_concurrency.MAX_CONCURRENCY 对齐；真正的档位在 execution 里定，
        # 这里只做兜底，不要用更小的魔数把云档的并发压回去。
        concurrency = int(payload.get("concurrency") or 0) or max(
            1, min(32, int(getattr(self.cfg.subtitle, "concurrency", 3) or 3))
        )
        retry_ids = [str(i) for i in (payload.get("retry_ids") or []) if str(i).strip()]
        result = subtitle_llm.optimize(
            items,
            client,
            batch_size=int(payload.get("batch_size") or subtitle_llm.DEFAULT_BATCH),
            max_tokens=int(getattr(self.cfg.llm, "max_tokens", 0) or 0) or None,
            concurrency=max(1, min(32, concurrency)),
            cancel=ctx.should_cancel,
            on_progress=on_progress,
            on_log=ctx.log,
            reference=reference,
            cache=cache,
            retry_segments=retry_ids or None,
            json_mode=bool(payload.get("json_mode")),
        )
        ctx.check_cancel()
        failed = result.get("failed") or []
        batches = int(result.get("batches") or 0)
        if batches and len(failed) >= batches and not result.get("changes"):
            first = failed[0] if failed else {}
            raise WBError(
                "LLM_ERROR",
                "所有批次都失败了，字幕没有改动",
                f"{first.get('code', '')}: {first.get('message', '')} {first.get('detail', '')}".strip(),
            )
        if failed:
            ctx.log(f"{len(failed)} 批失败，这些段保持原文")
        ctx.log(f"共 {result.get('changed', 0)} 段有改动")
        retry_job_id = str(payload.get("retry_job_id") or "")
        if retry_job_id:
            prev = self.repo.job_get(retry_job_id)
            prev_res = prev.get("result") if prev and isinstance(prev.get("result"), dict) else {}
            if prev_res:
                merged = [c for c in (prev_res.get("changes") or []) if isinstance(c, dict)]
                seen = {str(c.get("id")) for c in merged}
                for chg in result.get("changes") or []:
                    if isinstance(chg, dict) and str(chg.get("id")) not in seen:
                        merged.append(chg)
                prev_res["changes"] = merged
                prev_res["failed"] = result.get("failed") or []
                prev_res["changed"] = len(merged)
                prev_res["retried_at"] = db_now_iso()
                prev_res["retry_count"] = int(prev_res.get("retry_count") or 0) + 1
                self.repo.job_update(retry_job_id, result=prev_res)
                result["merged_into"] = retry_job_id
                ctx.log(f"失败批结果已合并回原任务（{len(merged)} 段改动）")
        if bool(payload.get("auto_apply")) and result.get("changes"):
            applied_res = self.subtitle_optimize_apply(project_id, changes=result["changes"])
            result["auto_applied"] = True
            result["applied"] = int(applied_res.get("applied") or 0)
            result["applied_at"] = db_now_iso()
            result["snapshot"] = str(applied_res.get("snapshot") or "")
            ctx.log(f"已自动应用 {result['applied']} 段改动")
        return result

    def subtitle_optimize_apply(
        self,
        project_id: str = "",
        changes: list[dict[str, Any]] | None = None,
        accepted_ids: list[str] | None = None,
        job_id: str = "",
        skip_stale: bool = False,
    ) -> dict[str, Any]:
        """把（用户接受的）改动落库。落库前先存快照，随时能回滚。"""
        if not project_id:
            raise WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        row = self.repo.transcript_get(project_id)
        if not row:
            raise WBError("NOT_FOUND", "这条视频还没有字幕", msg_code="err.TRANSCRIPT_MISSING")
        job: dict[str, Any] | None = None
        raw_changes = list(changes or [])
        if job_id:
            job = self.repo.job_get(job_id)
            if not job:
                raise WBError("NOT_FOUND", "找不到对应的优化任务")
            if (
                job.get("type") != "subtitle.optimize"
                or str(job.get("project_id") or "") != project_id
            ):
                raise WBError("VALIDATION", "优化任务与当前项目不匹配")
            if not raw_changes:
                raw_changes = list(((job.get("result") or {}).get("changes")) or [])
        current = subtitles.normalize(row.get("segments") or [])
        skipped_stale = 0
        effective_changes = raw_changes
        if skip_stale and raw_changes:
            seg_map = {str(s.get("id")): str(s.get("text") or "").strip() for s in current}
            kept_changes: list[dict[str, Any]] = []
            for item in raw_changes:
                if not isinstance(item, dict):
                    continue
                sid = str(item.get("id") or "")
                before = str(item.get("before") or "").strip()
                if sid in seg_map and (not before or seg_map[sid] == before):
                    kept_changes.append(item)
            skipped_stale = len(raw_changes) - len(kept_changes)
            effective_changes = kept_changes

        accepted = {str(i) for i in (accepted_ids or []) if str(i).strip()} or None
        items = subtitle_llm.apply_changes(current, effective_changes, accepted)
        if items == current:
            if job is not None and skipped_stale > 0:
                res = dict(job.get("result") or {})
                res["applied_at"] = db_now_iso()
                res["applied_count"] = 0
                self.repo.job_update(job_id, result=res)
            return {
                "project_id": project_id,
                "applied": 0,
                "skipped_stale": skipped_stale,
                "job_id": job_id,
                "segments": current,
                "qc": subtitles.qc(current),
                "stats": subtitles.stats(current),
                "snapshot": "",
            }
        use = {
            str(c["id"]): str(c.get("after") or "")
            for c in effective_changes
            if isinstance(c, dict) and (accepted is None or str(c.get("id")) in accepted)
        }
        applied = sum(
            1
            for seg in current
            if str(seg.get("id")) in use
            and (
                use[str(seg.get("id"))] == ""
                or use[str(seg.get("id"))] != str(seg.get("text") or "")
            )
        )
        snapshot = self._write_snapshot(project_id, current)
        self._store_subtitles(project_id, items)
        self.events.emit(
            "library.changed", {"project_id": project_id, "reason": "subtitle.optimize"}
        )
        if job is not None:
            res = dict(job.get("result") or {})
            res["applied_at"] = db_now_iso()
            res["applied_count"] = applied
            self.repo.job_update(job_id, result=res)
        return {
            "project_id": project_id,
            "applied": applied,
            "skipped_stale": skipped_stale,
            "job_id": job_id,
            "segments": items,
            "qc": subtitles.qc(items),
            "stats": subtitles.stats(items),
            "snapshot": str(snapshot),
        }

    def subtitle_optimize_dismiss(self, project_id: str = "", job_id: str = "") -> dict[str, Any]:
        """把某个已完成优化任务标为已忽略，不再提示恢复应用。"""
        if not project_id:
            raise WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        if not job_id:
            raise WBError("VALIDATION", "缺少 job_id", msg_code="err.MISSING_JOB_ID")
        job = self.repo.job_get(job_id)
        if not job:
            raise WBError("NOT_FOUND", "找不到对应的优化任务")
        if job.get("type") != "subtitle.optimize" or str(job.get("project_id") or "") != project_id:
            raise WBError("VALIDATION", "优化任务与当前项目不匹配")
        res = dict(job.get("result") or {})
        ts = db_now_iso()
        res["dismissed_at"] = ts
        self.repo.job_update(job_id, result=res)
        return {"project_id": project_id, "job_id": job_id, "dismissed_at": ts}

    def _parse_allow_no_words(self, value: bool | str | None) -> bool:
        """把 allow_no_words 的三种入参收成一个布尔。

        None/空串＝跟随配置；bool 原样；字符串认 estimate/true/1/yes 与
        skip/false/0/no，其它值直接报错——RPC 参数里混进别的词时静默当成 False
        会让用户以为开关没生效。
        """
        if value is None:
            return bool(getattr(self.cfg.subtitle, "split_allow_no_words", False))
        if isinstance(value, bool):
            return value
        text = str(value).strip().lower()
        if not text:
            return bool(getattr(self.cfg.subtitle, "split_allow_no_words", False))
        if text in ("estimate", "true", "1", "yes"):
            return True
        if text in ("skip", "false", "0", "no"):
            return False
        raise WBError(
            "VALIDATION",
            "allow_no_words 只能是 true / false / estimate / skip",
            f"收到的是 {value!r}",
        )

    def _sync_subtitle_cache(self) -> None:
        """把字幕缓存的开关/有效期对齐到配置。每次用之前同步一次，改配置不用重启。"""
        cache = getattr(self, "subtitle_cache", None)
        if cache is None:
            return
        cache.enabled = bool(getattr(self.cfg.subtitle, "cache_enabled", True))
        cache.ttl_days = int(getattr(self.cfg.subtitle, "cache_ttl_days", 7) or 7)

    def _subtitle_execution(self, task: str = "refine") -> dict[str, Any]:
        """按当前服务商档位算并发/批量/是否本机 GPU。配置坏了就退默认档，不让界面起不来。"""
        try:
            provider, _model = resolve_task_model(self.cfg.llm, task)
            return dict(resolve_provider_execution(provider, getattr(self.cfg, "subtitle", None)))
        except Exception:  # noqa: BLE001 - 档位解析失败只该降级，不该冒泡到装配期
            return {
                "profile": "cloud_standard",
                "thinking_protocol": "auto",
                "concurrency": 3,
                "optimize_batch_size": 25,
                "translate_batch_size": 10,
                "json_mode": False,
                "allow_empty_key": False,
                "local_gpu": False,
            }

    def _subtitle_reference(
        self,
        project_id: str,
        items: list[dict[str, Any]],
        client: Any,
        extra_context: str = "",
    ) -> tuple[str, Any]:
        """取「专名 + 补充背景」参考块与字幕缓存。参考块是增益不是前置条件，失败就降级。"""
        project = self.repo.project_get(project_id) or {}
        self._sync_subtitle_cache()
        cache = getattr(self, "subtitle_cache", None)
        try:
            info = subtitle_context.extract_context(
                items,
                client,
                title=str(project.get("title") or ""),
                description=str(project.get("description") or ""),
                extra_context=extra_context,
                cache=cache,
                auto_glossary=bool(getattr(self.cfg.subtitle, "auto_glossary", True)),
                glossary=list(getattr(self.cfg.subtitle.translate, "glossary", None) or []),
            )
            return subtitle_context.format_reference_block(info), cache
        except Exception as exc:  # noqa: BLE001 - 专名识别是可选增益
            self.events.toast(f"专名参考没取到，按无参考继续：{exc}", "warning")
            return extra_context, cache

    def subtitle_split(
        self,
        project_id: str = "",
        segment_ids: list[str] | None = None,
        allow_no_words: bool | str | None = None,
    ) -> dict[str, Any]:
        """提交一次智能断句任务。只产出候选，落库要用户或编排器再调 apply。"""
        if not project_id:
            raise WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        row = self.repo.transcript_get(project_id)
        if not row:
            raise WBError(
                "NOT_FOUND", "这条视频还没有字幕，先转录", msg_code="err.TRANSCRIPT_MISSING"
            )
        client = self._llm_client("split")
        if not client.configured:
            raise WBError(
                "LLM_NOT_CONFIGURED",
                "还没有配置大模型",
                "在 设置 → AI 里填好 base_url / api_key / model 再来断句",
            )
        items = subtitles.normalize(row.get("segments") or [])
        picked = [str(i) for i in (segment_ids or []) if str(i).strip()]
        if picked:
            wanted = set(picked)
            items = [seg for seg in items if str(seg.get("id")) in wanted]
        if not items:
            raise WBError("VALIDATION", "没有可断句的字幕")
        effective_allow = self._parse_allow_no_words(allow_no_words)
        execution = self._subtitle_execution("split")
        job = self.jobs.submit(
            "subtitle.split",
            project_id,
            {
                "project_id": project_id,
                "segment_ids": picked,
                "allow_no_words": effective_allow,
                "model": client.model,
                "concurrency": int(execution.get("concurrency") or 3),
            },
            pool="heavy" if execution.get("local_gpu") else None,
        )
        return {"job": job, "segments": len(items), "model": client.model}

    def _split_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        """跑智能断句。结果只放进 job.result，落库交给 apply（编排器或用户点确认）。"""
        project_id = str(payload.get("project_id") or "")
        row = self.repo.transcript_get(project_id)
        if not row:
            raise WBError("NOT_FOUND", "这条视频还没有字幕", msg_code="err.TRANSCRIPT_MISSING")
        items = subtitles.normalize(row.get("segments") or [])
        picked = [str(i) for i in (payload.get("segment_ids") or []) if str(i).strip()]
        if picked:
            wanted = set(picked)
            items = [seg for seg in items if str(seg.get("id")) in wanted]
        if not items:
            raise WBError("VALIDATION", "没有可断句的字幕")
        client = self._llm_client("split")
        ctx.log(f"用 {client.model} 断句 {len(items)} 段字幕")
        execution = self._subtitle_execution("split")
        concurrency = max(
            1, min(32, int(payload.get("concurrency") or execution.get("concurrency") or 3))
        )
        # 没有词级时间戳、又不许按字数估算时，split_subtitles 会直接 skip 掉整轮；
        # 那就别先花一次 LLM 调用去抽专名参考——那份参考在 skip 分支里一个字都用不上。
        if not payload.get("allow_no_words") and not any(bool(seg.get("words")) for seg in items):
            reference, cache = "", None
        else:
            reference, cache = self._subtitle_reference(
                project_id, items, client, str(payload.get("extra_context") or "")
            )

        def on_progress(done: int, total: int) -> None:
            ctx.progress(min(1.0, done / total) if total else 0.0, stage=f"断句中 {done}/{total}")

        result = subtitle_split.split_subtitles(
            items,
            client,
            max_cjk=int(getattr(self.cfg.subtitle, "split_max_cjk", 22) or 22),
            max_en=int(getattr(self.cfg.subtitle, "split_max_en", 16) or 16),
            allow_no_words=bool(payload.get("allow_no_words")),
            context_hint=reference,
            concurrency=concurrency,
            cache=cache,
            cancel=ctx.should_cancel,
            on_progress=on_progress,
            on_log=ctx.log,
        )
        ctx.check_cancel()
        if result.get("skipped"):
            reason = str(result.get("reason") or "")
            if reason == "no_word_timestamps":
                ctx.log("没有词级时间戳，按设置跳过断句")
            else:
                ctx.log(f"断句跳过：{reason}")
            return result
        failed = result.get("failed") or []
        if failed:
            ctx.log(f"{len(failed)} 段断句失败，已按规则降级")
        ctx.log(
            f"断句完成：{result.get('before_count', 0)} → {result.get('after_count', 0)} 段，"
            f"超长 {result.get('long_before', 0)} → {result.get('long_after', 0)}"
        )
        return result

    def subtitle_split_apply(
        self,
        project_id: str = "",
        segments: list[dict[str, Any]] | None = None,
        accepted_ids: list[str] | None = None,
        job_id: str = "",
    ) -> dict[str, Any]:
        """把断句结果落库。``segments`` 缺省时从 ``job_id`` 的结果取；写前留一份快照可回滚。"""
        if not project_id:
            raise WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        job = None
        if job_id:
            job = self.repo.job_get(job_id)
            if not job:
                raise WBError("NOT_FOUND", "找不到对应的断句任务")
            if (
                job.get("type") != "subtitle.split"
                or str(job.get("project_id") or "") != project_id
            ):
                raise WBError("VALIDATION", "断句任务与当前项目不匹配")
            res = dict(job.get("result") or {})
            if res.get("skipped"):
                return {
                    "project_id": project_id,
                    "applied": 0,
                    "skipped": True,
                    "reason": str(res.get("reason") or ""),
                }
            # RPC 的 segments 默认值是 []（不是 None）；只传 job_id 时要回落到任务结果。
            if not segments:
                segments = res.get("segments")
        if not segments:
            raise WBError("VALIDATION", "没有可应用的断句结果")
        new_items = subtitles.normalize(segments)
        wanted = [str(i) for i in (accepted_ids or []) if str(i).strip()]
        if wanted:
            keep = set(wanted)
            filtered = [seg for seg in new_items if str(seg.get("id")) in keep]
            if filtered:
                new_items = filtered
        if not new_items:
            raise WBError("VALIDATION", "断句结果为空，未做改动")
        row = self.repo.transcript_get(project_id)
        if not row:
            raise WBError("NOT_FOUND", "这条视频还没有字幕", msg_code="err.TRANSCRIPT_MISSING")
        current = subtitles.normalize(row.get("segments") or [])
        snapshot = self._write_snapshot(project_id, current, reason="subtitle.split")
        self._store_subtitles(project_id, new_items)
        ts = db_now_iso()
        if job is not None:
            res = dict(job.get("result") or {})
            res["applied_at"] = ts
            res["applied_count"] = len(new_items)
            self.repo.job_update(job_id, result=res)
        self.events.emit("library.changed", {"project_id": project_id, "reason": "subtitle.split"})
        return {
            "project_id": project_id,
            "applied": len(new_items),
            "before": len(current),
            "job_id": job_id,
            "segments": new_items,
            "qc": subtitles.qc(new_items),
            "stats": subtitles.stats(new_items),
            "snapshot": str(snapshot),
            "applied_at": ts,
        }

    def subtitle_split_dismiss(self, project_id: str = "", job_id: str = "") -> dict[str, Any]:
        """把某个已完成断句任务标为已忽略，不再提示恢复应用。"""
        if not project_id:
            raise WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        if not job_id:
            raise WBError("VALIDATION", "缺少 job_id", msg_code="err.MISSING_JOB_ID")
        job = self.repo.job_get(job_id)
        if not job:
            raise WBError("NOT_FOUND", "找不到对应的断句任务")
        if job.get("type") != "subtitle.split" or str(job.get("project_id") or "") != project_id:
            raise WBError("VALIDATION", "断句任务与当前项目不匹配")
        res = dict(job.get("result") or {})
        ts = db_now_iso()
        res["dismissed_at"] = ts
        self.repo.job_update(job_id, result=res)
        return {"project_id": project_id, "job_id": job_id, "dismissed_at": ts}

    def subtitle_cache_stats(self) -> dict[str, Any]:
        """字幕 AI 缓存占用。"""
        cache = self.subtitle_cache
        try:
            stats = cache.stats()
        except Exception as exc:  # noqa: BLE001 - 统计失败要能说人话
            raise WBError("CACHE_ERROR", f"缓存统计失败：{exc}") from exc
        return {"root": str(cache.root), **stats}

    def subtitle_cache_clear(self) -> dict[str, Any]:
        """清空字幕 AI 缓存。"""
        cache = self.subtitle_cache
        try:
            cleared = cache.clear()
        except Exception as exc:  # noqa: BLE001 - 清理失败要能说人话
            raise WBError("CACHE_ERROR", f"缓存清理失败：{exc}") from exc
        return {"root": str(cache.root), **cleared}

    def _snapshot_path(self, project_id: str) -> Path:
        project = self.repo.project_get(project_id) or {}
        root = Path(str(project.get("root_dir") or ""))
        return root / "transcript.prev.json"

    def _write_snapshot(
        self,
        project_id: str,
        items: list[dict[str, Any]],
        *,
        reason: str = "subtitle.optimize",
    ) -> Path:
        """在项目目录里留一份改前副本。放在媒体目录而不是临时目录，是为了用户自己也能翻。"""
        path = self._snapshot_path(project_id)
        payload = {
            "at": time.strftime("%Y-%m-%dT%H:%M:%S"),
            "reason": reason,
            "segments": items,
        }
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        except OSError as exc:
            self.events.toast(f"优化前快照没写成：{exc}", "warning")
        return path

    def subtitle_rollback(self, id: str = "") -> dict[str, Any]:
        """回到上一次「应用」之前。只保留一层，够用且不会让人猜。"""
        if not id:
            raise WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        path = self._snapshot_path(id)
        if not path.is_file():
            raise WBError("NOT_FOUND", "没有找到可回滚的版本")
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise WBError("INTERNAL", "快照文件读不出来", str(exc)) from exc
        items = subtitles.normalize(payload.get("segments") or [])
        if not items:
            raise WBError("CONFLICT", "快照是空的，无法回滚")
        self._store_subtitles(id, items)
        self.events.emit("library.changed", {"project_id": id, "reason": "subtitle.rollback"})
        return {
            "project_id": id,
            "segments": items,
            "qc": subtitles.qc(items),
            "stats": subtitles.stats(items),
            "restored_at": payload.get("at") or "",
        }

    # ------------------------------------------------------------ P2-05 翻译
    #
    # 翻译**不碰原始字幕**。译文一律先落 ``wb_subtitle``（kind="translation"、
    # status="draft"），用户确认后才写文件——方案书原则 7：AI 产出是草稿。
    # 好处不止一个：重译同一种语言是替换草稿，原始转录永远安全；
    # 单条重试也能直接拿草稿当底稿，不用把整篇重新喂给模型。

    def subtitle_translate(
        self,
        project_id: str = "",
        target: str = "auto",
        layout: str = "",
        batch_size: int = 0,
        segment_ids: list[str] | None = None,
        extra_context: str = "",
        mode: str = "standard",
    ) -> dict[str, Any]:
        """提交一次翻译任务。目标语言与翻译模式在这里就定死，任务里不再猜。"""
        if not project_id:
            raise WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        row = self.repo.transcript_get(project_id)
        if not row:
            raise WBError(
                "NOT_FOUND", "这条视频还没有字幕，先转录", msg_code="err.TRANSCRIPT_MISSING"
            )
        items = subtitles.normalize(row.get("segments") or [])
        if not items:
            raise WBError("VALIDATION", "字幕是空的，没什么可翻译")
        client = self._llm_client("translate")
        if not client.configured:
            raise WBError(
                "LLM_NOT_CONFIGURED",
                "还没有配置大模型",
                "在 设置 → AI 里填好 base_url / api_key / model 再来翻译",
            )
        want = (target or self.cfg.subtitle.translate.target or "auto").strip().lower()
        if want not in TRANSLATE_TARGETS:
            raise WBError("VALIDATION", f"target 只能是 {' / '.join(TRANSLATE_TARGETS)}", want)
        resolved = translator.resolve_target(want, items, ui_language=self.cfg.app.language)
        if resolved not in ("zh", "en", "ja"):
            raise WBError("VALIDATION", "目标语言只能是 zh / en / ja", resolved)
        translation_mode = (mode or "standard").strip().lower()
        if translation_mode not in translator.TRANSLATE_MODES:
            raise WBError(
                "VALIDATION",
                f"翻译模式只能是 {' / '.join(translator.TRANSLATE_MODES)}",
                mode,
            )
        picked = [str(i) for i in (segment_ids or []) if str(i).strip()]
        execution = self._subtitle_execution("translate")
        effective_batch = max(
            1,
            min(
                50,
                int(
                    batch_size or execution.get("translate_batch_size") or translator.DEFAULT_BATCH
                ),
            ),
        )
        job = self.jobs.submit(
            "subtitle.translate",
            project_id,
            {
                "project_id": project_id,
                "target": resolved,
                "requested_target": want,
                "layout": (layout or self.cfg.subtitle.translate.layout),
                "batch_size": effective_batch,
                "segment_ids": picked,
                "model": client.model,
                "extra_context": extra_context,
                "mode": translation_mode,
                "concurrency": max(1, int(execution.get("concurrency") or 3)),
                "json_mode": bool(execution.get("json_mode")),
            },
            pool="heavy" if execution.get("local_gpu") else None,
        )
        return {
            "job": job,
            "target": resolved,
            "source": translator.detect_source(items),
            "segments": len(items),
            "model": client.model,
        }

    def _translate_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        """跑翻译，把草稿写进 ``wb_subtitle``。原始字幕一个字节都不改。"""
        project_id = str(payload.get("project_id") or "")
        row = self.repo.transcript_get(project_id)
        if not row:
            raise WBError("NOT_FOUND", "这条视频还没有字幕", msg_code="err.TRANSCRIPT_MISSING")
        target = str(payload.get("target") or "")
        base = subtitles.normalize(row.get("segments") or [])
        # 底稿优先取已有草稿：重试几段时，其它段的译文必须还在（否则用户会看到
        # "重试一条、丢掉整篇"）。草稿里没有的段就留空，由模型补。
        draft = self.repo.subtitle_get(project_id, kind="translation", language=target)
        if draft and draft.get("segments"):
            have = {
                str(seg.get("id")): str(seg.get("translated_text") or "")
                for seg in draft["segments"]
            }
            for seg in base:
                seg["translated_text"] = have.get(str(seg.get("id")), "")
        else:
            for seg in base:
                seg["translated_text"] = ""

        client = self._llm_client("translate")
        reference, cache = self._subtitle_reference(
            project_id, base, client, str(payload.get("extra_context") or "")
        )
        glossary = list(self.cfg.subtitle.translate.glossary or [])
        ctx.log(
            f"用 {client.model} 翻译成{translator.LANG_NAMES.get(target, target)}，{len(base)} 段"
        )

        def on_progress(done: int, total: int) -> None:
            ctx.progress(
                min(1.0, done / total) if total else 0.0,
                stage=f"翻译中 {done}/{total}",
            )

        execution = self._subtitle_execution("translate")
        concurrency = max(
            1,
            min(
                32,
                int(payload.get("concurrency") or execution.get("concurrency") or 3),
            ),
        )
        result = translator.translate(
            base,
            client,
            target=target,
            glossary=glossary,
            batch_size=int(payload.get("batch_size") or translator.DEFAULT_BATCH),
            max_tokens=int(getattr(self.cfg.llm, "max_tokens", 0) or 0) or None,
            concurrency=concurrency,
            cancel=ctx.should_cancel,
            on_progress=on_progress,
            on_log=ctx.log,
            retry_ids=[str(i) for i in (payload.get("segment_ids") or []) if str(i)],
            extra_context=reference,
            cache=cache,
            json_mode=bool(payload.get("json_mode", execution.get("json_mode"))),
            mode=str(payload.get("mode") or "standard"),
        )
        ctx.check_cancel()
        if not result.get("translated") and result.get("failed"):
            first = result["failed"][0]
            raise WBError(
                "LLM_ERROR",
                "所有批次都失败了，没有译文",
                f"{first.get('code', '')}: {first.get('message', '')} {first.get('detail', '')}".strip(),
            )
        if result.get("failed"):
            ctx.log(f"{len(result['failed'])} 段失败，可以在界面上单独重试")
        self.repo.subtitle_upsert(
            project_id,
            kind="translation",
            language=target,
            format="json",
            segments=result["segments"],
            status="draft",
        )
        return {
            "target": target,
            "translated": result["translated"],
            "filled": result.get("filled", result["translated"]),
            "total": result["total"],
            "failed": result["failed"],
            "batches": result["batches"],
            "model": result["model"],
            "segments": result["segments"],
        }

    def subtitle_translation(self, project_id: str = "", target: str = "") -> dict[str, Any]:
        """回读草稿（编辑器打开时恢复上次翻译结果）。"""
        if not project_id:
            raise WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        want = (target or self.cfg.subtitle.translate.target or "").strip().lower()
        if want in ("", "auto"):
            # auto 在这里不能留：草稿是按具体语言存的，取已存的那一份即可。
            rows = [
                r for r in self.repo.subtitle_list(project_id) if r.get("kind") == "translation"
            ]
            row = rows[0] if rows else None
        else:
            row = self.repo.subtitle_get(project_id, kind="translation", language=want)
        if not row:
            return {"found": False, "project_id": project_id, "target": want, "segments": []}
        return {
            "found": True,
            "project_id": project_id,
            "target": row.get("language") or want,
            "status": row.get("status") or "draft",
            "updated_at": row.get("updated_at") or "",
            "segments": row.get("segments") or [],
        }

    def subtitle_translation_apply(
        self,
        project_id: str = "",
        target: str = "",
        layout: str = "",
        accepted_ids: list[str] | None = None,
        overrides: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        """人工确认后落盘：``subtitle.{lang}.srt``（纯译文）+ ``subtitle.bilingual.ass``（双语）。

        ``accepted_ids`` 为空＝全接受；给了列表就只认这些段有译文，其余退回原文。
        ``overrides`` 是界面改过的译文，先合进草稿再落盘（草稿同步更新，重开还能看到）。
        """
        if not project_id:
            raise WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        want = (target or self.cfg.subtitle.translate.target or "").strip().lower()
        rows = [r for r in self.repo.subtitle_list(project_id) if r.get("kind") == "translation"]
        row = None
        for cand in rows:
            if cand.get("language") == want:
                row = cand
                break
        if row is None and want in ("", "auto") and rows:
            row = rows[0]
        if row is None:
            raise WBError("NOT_FOUND", "这个语言还没有译文，先翻译")
        items = subtitles.normalize(row.get("segments") or [])
        if not items:
            raise WBError("CONFLICT", "草稿是空的，无法写入文件")
        # 界面改过的译文先合进来，再谈接受/拒绝——合完的 items 下面会回写草稿，
        # 所以"编辑 → 确认 → 重开还在"这条链是真的，不是只改了内存。
        for key, value in (overrides or {}).items():
            for seg in items:
                if str(seg.get("id")) == str(key):
                    seg["translated_text"] = str(value or "")
                    break
        accepted = {str(i) for i in (accepted_ids or []) if str(i).strip()}
        if accepted:
            for seg in items:
                if str(seg.get("id")) not in accepted:
                    seg["translated_text"] = ""
        write_bilingual = bool(getattr(self.cfg.subtitle.translate, "bilingual", True))
        mode = layout or self.cfg.subtitle.translate.layout
        merged = translator.merge_bilingual(items, mode) if write_bilingual else []
        project = self.repo.project_get(project_id) or {}
        root = Path(str(project.get("root_dir") or ""))
        lang = str(row.get("language") or want or "en")
        srt_path = root / f"subtitle.{lang}.srt"
        ass_path = root / "subtitle.bilingual.ass"
        # 纯译文 SRT：把译文搬到 text 上再复用 format_srt，不为译文再造一个格式化函数
        srt_items = [
            {
                "id": s.get("id"),
                "start_ms": s.get("start_ms"),
                "end_ms": s.get("end_ms"),
                "text": str(s.get("translated_text") or s.get("text") or ""),
            }
            for s in items
        ]
        written: list[str] = [str(srt_path)]
        try:
            root.mkdir(parents=True, exist_ok=True)
            srt_path.write_text(format_srt(srt_items), encoding="utf-8")
            if write_bilingual:
                ass_path.write_text(subtitles.format_ass(merged), encoding="utf-8")
                written.append(str(ass_path))
        except OSError as exc:
            raise WBError("IO", "字幕文件写入失败", str(exc)) from exc
        self.repo.asset_upsert(
            project_id, "subtitle", str(srt_path), language=lang, bytes=srt_path.stat().st_size
        )
        if write_bilingual:
            self.repo.asset_upsert(
                project_id,
                "subtitle",
                str(ass_path),
                language="bilingual",
                bytes=ass_path.stat().st_size,
            )
            self.repo.subtitle_upsert(
                project_id,
                kind="bilingual",
                language=lang,
                format="ass",
                segments=merged,
                path=str(ass_path),
                status="ready",
            )
        self.repo.subtitle_upsert(
            project_id,
            kind="translation",
            language=lang,
            format="json",
            segments=items,
            path=str(srt_path),
            status="confirmed",
        )
        self.events.emit(
            "library.changed", {"project_id": project_id, "reason": "subtitle.translate"}
        )
        return {
            "project_id": project_id,
            "target": lang,
            "layout": mode,
            "files": written,
            "segments": len(merged) if write_bilingual else len(items),
            "translated": sum(1 for s in items if str(s.get("translated_text") or "")),
            "srt": srt_path.name,
            "ass": ass_path.name if write_bilingual else "",
            "bilingual": write_bilingual,
        }

    # ------------------------------------------------------------ P2-05 术语表

    def glossary_get(self) -> dict[str, Any]:
        cfg = self.cfg.subtitle.translate
        pairs = translator.parse_glossary(cfg.glossary)
        return {
            "entries": list(cfg.glossary or []),
            "pairs": [{"source": a, "target": b} for a, b in pairs],
            "target": cfg.target,
            "bilingual": bool(cfg.bilingual),
            "layout": cfg.layout,
        }

    def glossary_put(self, entries: list[str] | None = None) -> dict[str, Any]:
        """整表替换术语表并落盘。非法行在这里就挡掉，别等翻译时静默少一条。"""
        raw = [str(e).strip() for e in (entries or []) if str(e).strip()]
        bad = [e for e in raw if not translator.parse_glossary([e])]
        if bad:
            raise WBError(
                "VALIDATION",
                "这些行不是「原文=译文」的格式",
                "；".join(bad[:3]),
            )
        self.cfg.apply({"subtitle": {"translate": {"glossary": raw}}})
        saved = self.cfg.save()
        self.events.emit_now("app.settings", {"settings": self.cfg.public_view(), "saved": saved})
        return {"entries": raw, "count": len(raw), "saved": saved}

    def glossary_import_csv(self, path: str = "", merge: bool = True) -> dict[str, Any]:
        """从 CSV 导入术语表。表头可有可无，只认「第一列=原文，第二列=译文」。"""
        if not path:
            raise WBError("VALIDATION", "缺少文件路径")
        src = Path(path)
        if not src.is_file():
            raise WBError("NOT_FOUND", "找不到这个 CSV", str(src))
        try:
            text = src.read_text(encoding="utf-8-sig")
        except UnicodeDecodeError:
            # 国内导出的表格常见 GBK，直接失败会让用户以为是软件坏了
            text = src.read_text(encoding="gbk", errors="replace")
        except OSError as exc:
            raise WBError("IO", "CSV 读不出来", str(exc)) from exc
        rows = list(csv.reader(io.StringIO(text)))
        entries: list[str] = []
        for row in rows:
            cells = [str(c).strip() for c in row if str(c).strip()]
            if len(cells) < 2:
                continue
            if cells[0].lower() in {"source", "原文", "term"}:
                continue  # 表头
            entries.append(f"{cells[0]}={cells[1]}")
        if not entries:
            raise WBError("VALIDATION", "这个 CSV 里没有可用的术语行", str(src))
        if merge:
            have = {
                str(e).split("=", 1)[0]: i
                for i, e in enumerate(
                    [str(x).strip() for x in (self.cfg.subtitle.translate.glossary or [])]
                )
            }
            merged = [
                str(x).strip()
                for x in (self.cfg.subtitle.translate.glossary or [])
                if str(x).strip()
            ]
            for e in entries:
                key = e.split("=", 1)[0]
                if key in have:
                    merged[have[key]] = e
                else:
                    merged.append(e)
                    have[key] = len(merged) - 1
            entries = merged
        return self.glossary_put(entries)

    def glossary_export_csv(self, path: str = "") -> dict[str, Any]:
        """导出术语表 CSV。不给路径就写到项目媒体根目录下，方便直接拿走出去。"""
        target_path = Path(path) if path else Path(self.cfg.media_root) / "glossary.csv"
        rows = [["source", "target"]]
        for source, dest in translator.parse_glossary(self.cfg.subtitle.translate.glossary):
            rows.append([source, dest])
        try:
            target_path.parent.mkdir(parents=True, exist_ok=True)
            with target_path.open("w", newline="", encoding="utf-8-sig") as handle:
                csv.writer(handle).writerows(rows)
        except OSError as exc:
            raise WBError("IO", "CSV 写不出去", str(exc)) from exc
        return {"path": str(target_path), "count": len(rows) - 1}

    # ------------------------------------------------------------ P2-06 导出
    #
    # 三件事在这里决定清楚：
    # 1. **文本格式同步写**（srt/ass/vtt 只是几 KB），视频 mux/烧录进任务队列；
    # 2. **字号按输出高度缩放**（720P 基准，方案书 5.11.2）——样式表里存的是基准值，
    #    导出时才算目标值，不能把 1080P 的字号写进样式库；
    # 3. **软字幕必须回头验流**：ffmpeg 退出码 0 不等于字幕进了容器，
    #    只有 ffprobe 里真有一条 subtitle 流才算成功。

    EXPORT_FORMATS = ("srt", "ass", "vtt")

    def subtitle_export(
        self,
        project_id: str = "",
        formats: list[str] | None = None,
        mode: str = "none",
        height: int = 0,
        width: int = 0,
        style_id: str = "",
        language: str = "",
        out_dir: str = "",
        strip_punctuation: bool = False,
    ) -> dict[str, Any]:
        if not project_id:
            raise WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        mode = str(mode or "none").strip().lower()
        if mode not in {"none", "soft", "hard"}:
            raise WBError("VALIDATION", f"不认识的导出方式：{mode}")
        formats = [f.strip().lower() for f in (formats or []) if str(f).strip()]
        formats = [f for f in dict.fromkeys(formats) if f in self.EXPORT_FORMATS]
        if mode != "none" and "ass" not in formats:
            # 软/硬字幕都要有 ASS 源文件，没选也要生成——否则任务一开始就缺输入。
            formats.append("ass")
        if not formats and mode == "none":
            raise WBError("VALIDATION", "至少选一种字幕格式")

        project = self.repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "项目不存在", msg_code="err.PROJECT_NOT_FOUND")
        row = self.repo.transcript_get(project_id) or {}
        items = subtitles.normalize(row.get("segments") or [])
        if not items:
            raise WBError("CONFLICT", "还没有字幕，先转录或导入字幕")
        root = Path(str(project.get("root_dir") or ""))
        default_export_dir = root / "export"
        out_dir_path, is_custom = self._resolve_export_out_dir(out_dir)
        if not is_custom:
            out_dir_path = default_export_dir
        assets = self.repo.asset_list(project_id)
        source = next((a for a in assets if a.get("kind") == "source"), None)
        source_path = Path(str((source or {}).get("path") or ""))

        lang = str(language or "").strip()
        layout = self.cfg.subtitle.translate.layout
        payload_items = items
        # 纯译文版本单独留一份：SRT/VTT 是单层格式，塞"原文＋译文"进去
        # 只会让播放器把两句挤在一起。ASS 才用 lines 做双行。
        plain_items = items
        if lang:
            draft = self.repo.subtitle_get(project_id, kind="translation", language=lang)
            if not draft:
                raise WBError("NOT_FOUND", f"还没有 {lang} 的译文，先翻译再导出")
            draft_items = draft.get("segments") or []
            payload_items = translator.merge_bilingual(draft_items, layout)
            plain_items = [
                {
                    "id": seg.get("id"),
                    "start_ms": seg.get("start_ms"),
                    "end_ms": seg.get("end_ms"),
                    "text": str(seg.get("translated_text") or seg.get("text") or ""),
                }
                for seg in subtitles.normalize(draft_items)
            ]

        want = int(height or 0)
        want_w = int(width or 0)
        if want <= 0 or want_w <= 0:
            want = 0
            want_w = 0
            if source_path.is_file():
                try:
                    probe = self._ffmpeg.probe(source_path)
                    want = int(getattr(probe, "height", 0) or 0)
                    # width 用 getattr：MediaInfo 有这个字段，但测试替身可能只
                    # 给 height。取不到就退回 0（保持旧行为），不要为此报错。
                    want_w = int(getattr(probe, "width", 0) or 0)
                except WBError:
                    want = 0
                    want_w = 0
            want = want or styles_core.REF_HEIGHT["landscape"]
        # 有效样式：显式 style_id > 项目覆盖 > 全局 > 内置（同一入口，别在这里再拼一遍）
        style, scope = self.effective_style(project_id=project_id, style_id=style_id)
        style, style_warnings = styles_core.validate(style)
        style_digest = self.style_hash(style)
        fonts = self._actual_fonts(style)

        suffix = lang or "orig"
        prefix = (
            exporter.clean_title(project.get("title") or source_path.stem or project_id, "字幕")
            if is_custom
            else ""
        )
        files: list[dict[str, Any]] = []
        try:
            out_dir_path.mkdir(parents=True, exist_ok=True)
            for fmt in formats:
                if is_custom:
                    path = Path(unique_path(str(out_dir_path / f"{prefix}.{suffix}.{fmt}")))
                else:
                    path = out_dir_path / f"subtitle.{suffix}.{fmt}"
                if fmt == "srt":
                    # SRT 的格式化器不收 strip_punctuation，导出层自己剥（只作用于本次文件）。
                    srt_items = (
                        [
                            {
                                **seg,
                                "text": subtitles.strip_trailing_punctuation(
                                    str(seg.get("text") or "")
                                ),
                            }
                            for seg in plain_items
                        ]
                        if strip_punctuation
                        else plain_items
                    )
                    body = format_srt(srt_items)
                elif fmt == "vtt":
                    body = subtitles.format_vtt(plain_items, strip_punctuation=strip_punctuation)
                else:
                    body = subtitles.format_ass(
                        payload_items,
                        style=fonts_mod.resolve_style_fonts(style),
                        height=want,
                        # 竖屏源 1080×1920：只给高度会让 PlayResX 反推成 3413，
                        # 折行按假宽度算就不折了。探到真实宽度就一起给。
                        width=want_w,
                        strip_punctuation=strip_punctuation,
                    )
                path.write_text(body, encoding="utf-8")
                self.repo.asset_upsert(
                    project_id, "subtitle", str(path), language=suffix, bytes=path.stat().st_size
                )
                files.append({"format": fmt, "path": str(path), "bytes": path.stat().st_size})
        except OSError as exc:
            raise WBError("IO", "字幕文件写入失败", str(exc)) from exc

        result: dict[str, Any] = {
            "project_id": project_id,
            "mode": mode,
            "height": want,
            "style_id": str(style.get("id") or ""),
            "style_scope": scope,
            "style_hash": style_digest,
            "style_warnings": style_warnings,
            "actual_fonts": fonts,
            "files": files,
            "out_dir": str(out_dir_path),
            "custom_dir": is_custom,
            "job_id": "",
        }
        if mode == "none":
            self.events.emit(
                "library.changed", {"project_id": project_id, "reason": "subtitle.export"}
            )
            return result

        ass_path = next((Path(f["path"]) for f in files if f["format"] == "ass"), None)
        if ass_path is None:
            raise WBError("INTERNAL", "ASS 没写出来，无法导出视频")
        if not source_path.is_file():
            raise WBError("NOT_FOUND", "找不到源视频，无法导出视频")
        if not self._ffmpeg.available:
            self._ffmpeg.require()  # 抛 DEPENDENCY_MISSING，文案统一
        if is_custom:
            output = Path(unique_path(str(out_dir_path / f"{prefix}.{want}p.{mode}.mp4")))
        else:
            output = out_dir_path / f"{source_path.stem}.{want}p.{mode}.mp4"
        # 任务吃的是自己那份快照，不是会被下次导出覆盖的 subtitle.orig.ass；
        # 内部快照始终留在项目默认 export/ 目录，绝不污染用户自定义导出目录。
        job_ass = self._style_snapshot_ass(ass_path, style_digest, snapshot_dir=default_export_dir)
        job = self.jobs.submit(
            "video.export",
            project_id,
            {
                "source": str(source_path),
                "subtitle": str(job_ass),
                "output": str(output),
                "mode": mode,
                "height": want,
                "language": suffix,
                "duration_ms": int((source or {}).get("duration_ms") or 0),
                # 快照：任务启动那一刻的样式与字体，后续再改样式不影响这一版成片
                "style_snapshot": style,
                "style_hash": style_digest,
                "actual_fonts": fonts,
            },
        )
        result["job_id"] = job.get("id") or ""
        result["job"] = job
        result["output"] = str(output)
        return result

    def _style_snapshot_ass(
        self, ass_path: Path, style_digest: str, snapshot_dir: Path | None = None
    ) -> Path:
        """给一个任务单独留一份 ASS，文件名带样式指纹。

        导出产物 `subtitle.orig.ass` 是**用户可见的那一份**，下次导出会被覆盖。
        任务如果直接吃它，就出现「任务启动之后改样式、又点了一次导出，先前那条
        任务烧出来的却是新样式」——成片和它记录的快照对不上。指纹写进文件名，
        同名同内容，不同样式各占一份，谁都不覆盖谁。
        """
        digest = (style_digest or "").strip()[:16] or "nohash"
        name = f"{ass_path.stem}@{digest}{ass_path.suffix}"
        if snapshot_dir is not None:
            snapshot_dir.mkdir(parents=True, exist_ok=True)
            target = snapshot_dir / name
        else:
            target = ass_path.with_name(name)
        # 落盘即冻结：存在就不再写。任务可能已经读完它开始烧了，
        # 「内容不一样就覆盖一遍」等于把正在跑的任务的输入换掉。
        if not target.is_file():
            target.write_bytes(ass_path.read_bytes())
        return target

    def _export_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        mode = str(payload.get("mode") or "soft")
        source = Path(str(payload.get("source") or ""))
        subtitle = Path(str(payload.get("subtitle") or ""))
        output = Path(str(payload.get("output") or ""))
        if not source.is_file() or not subtitle.is_file():
            raise WBError("NOT_FOUND", "导出输入缺文件")
        ctx.check_cancel()
        ctx.progress(0.05, "准备导出")
        ctx.log(f"{'软字幕' if mode == 'soft' else '硬字幕'}：{output.name}")
        try:
            if mode == "soft":
                self._ffmpeg.mux_subtitle(
                    source,
                    subtitle,
                    output,
                    language="chi",
                    title=subtitle.stem,
                    **ctx.guard_kwargs(),
                )
            else:
                duration_ms = int(payload.get("duration_ms") or 0)
                if duration_ms <= 0:
                    try:
                        duration_ms = int(self._ffmpeg.probe(source).duration_ms or 0)
                    except WBError:
                        duration_ms = 0
                on_progress = _make_ffmpeg_progress(
                    ctx,
                    total_ms=duration_ms,
                    start=0.05,
                    end=0.90,
                    stage="烧录字幕",
                )
                ctx.progress(0.05, "烧录字幕")
                self._ffmpeg.burn_subtitle(
                    source,
                    subtitle,
                    output,
                    encoder=self._encoder_name(),
                    duration_ms=duration_ms,
                    on_progress=on_progress,
                    on_log=ctx.log,
                    **ctx.guard_kwargs(),
                )
        except WBError:
            try:
                output.unlink(missing_ok=True)
            except OSError:
                pass
            raise
        ctx.check_cancel()
        ctx.progress(0.9, "校验产物")
        info = self._ffmpeg.probe(output)
        if mode == "soft" and not self._ffmpeg.subtitle_streams(output):
            # 退出码 0 但容器里没有字幕流——只可能是 -map 写错，
            # 让用户拿到一个"看起来成功、打开没字幕"的文件比直接失败更糟。
            raise WBError("PROCESS_FAILED", "软字幕没有进容器，导出文件不可用", str(output))
        project_id = ctx.project_id or str(payload.get("project_id") or "")
        if project_id:
            self.repo.asset_upsert(
                project_id,
                "export",
                str(output),
                bytes=info.bytes,
                duration_ms=info.duration_ms,
                language=str(payload.get("language") or ""),
            )
            self.events.emit(
                "library.changed", {"project_id": project_id, "reason": "subtitle.export"}
            )
        ctx.progress(1.0, "完成")
        return {
            "output": str(output),
            "mode": mode,
            "height": info.height,
            "bytes": info.bytes,
            "duration_ms": info.duration_ms,
        }

    def _store_subtitles(
        self,
        project_id: str,
        items: list[dict[str, Any]],
        *,
        origin: str = "",
        language: str = "",
    ) -> None:
        """写三处：数据库、``transcript.json``、``transcript.srt``。

        少写任何一处都会造成"界面上是对的、导出出来是旧的"这类很难查的问题，
        所以干脆一次写完。写文件失败只记日志不抛——数据库已经是最新，导出会重建。

        ``origin``（素材来源，见 ``core/summary_source.py``）只在**首次取到素材**时由
        调用方给。留空表示"沿用这份 transcript.json 里已有的值"——用户编辑字幕、优化、
        翻译之后来源没变，把 B站 AI 字幕改回"本机 ASR"会让下一版总结的可信度说明失真。
        """
        project = self.repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "项目不存在", msg_code="err.PROJECT_NOT_FOUND")
        root = Path(str(project.get("root_dir") or ""))
        row = self.repo.transcript_get(project_id) or {}
        json_path = root / "transcript.json"
        srt_path = root / "transcript.srt"
        payload: dict[str, Any] = {}
        if json_path.is_file():
            try:
                payload = json.loads(json_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                payload = {}
        payload["segments"] = items
        payload["duration_ms"] = items[-1]["end_ms"] if items else 0
        payload["language"] = str(language or payload.get("language") or row.get("language") or "")
        payload.setdefault("model", row.get("model") or "")
        # 来源跟着字幕走：显式给了就用新的，没给就保住盘上那份（老项目没有这个键 ⇒ asr）
        payload["origin"] = (
            summary_source_mod.normalize_origin(origin)
            if str(origin or "").strip()
            else summary_source_mod.normalize_origin(payload.get("origin"))
        )
        try:
            json_path.parent.mkdir(parents=True, exist_ok=True)
            json_path.write_text(
                json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
            )
            srt_path.write_text(format_srt(items), encoding="utf-8")
            # transcript.json 已被编辑/断句/优化/外源字幕改写，旧 ASR 缓存标记随之失效，
            # 避免后续转录误命中并把人工改过的字幕当成原始 ASR 缓存回写。
            invalidate_transcribe_cache(root)
        except OSError as exc:  # pragma: no cover - 磁盘满/权限问题
            self.events.toast(f"字幕文件写入失败：{exc}", "warning")

        self.repo.transcript_upsert(
            project_id,
            segments=items,
            language=str(language or row.get("language") or ""),
            model=str(row.get("model") or ""),
            srt_path=str(srt_path),
        )
        if self.repo.project_get(project_id):
            self.repo.project_update(project_id, stage="transcribed")
        self.events.emit_now("library.changed", {"project_id": project_id, "reason": "subtitle"})

    def _probe_bili_quality(self, bvid: str, cid: int | None = None) -> dict[str, Any]:
        """下载前 playurl 画质探测（供 download_worker 注入的 quality_prober）。

        返回 ``source_max_quality`` / ``available_max_quality`` / ``logged_in``；失败返回空 dict，
        由 worker 容错不阻塞下载。
        """
        if not bvid or not cid:
            return {}
        params = {
            "bvid": str(bvid),
            "cid": int(cid),
            "qn": 120,
            "fnval": 4048,
            "fourk": 1,
        }
        data: dict[str, Any] | None = None
        for signed in (True, False):
            try:
                data = self._gateway.get_data(
                    PLAYURL_ENDPOINT, params, action="探测画质", signed=signed
                )
                break
            except Exception:  # noqa: BLE001 —— 签名失败回落不签名再试一次
                continue
        if not isinstance(data, dict):
            return {}
        try:
            logged_in = bool(self._gateway.is_logged_in())
        except Exception:  # noqa: BLE001
            logged_in = False
        return parse_playurl_quality(data, logged_in=logged_in)

    def _clean_bili_overwrite_proxy(self, project_id: str) -> None:
        """高画质重下覆盖后清旧编辑代理（磁盘产物 + 状态 + DB proxy 资产记录），容错不抛。"""
        try:
            self._proxy.clear(project_id)
        except Exception as exc:  # noqa: BLE001
            self.logger.warning("代理文件清理失败（不影响下载）：%s", exc)
        try:
            for row in self.repo.asset_list(project_id):
                if (
                    str(row.get("kind") or "") == "proxy"
                    and str(row.get("status") or "") != "deleted"
                ):
                    self.repo.asset_set_status(str(row.get("id") or ""), "deleted")
        except Exception as exc:  # noqa: BLE001
            self.logger.warning("代理资产记录清理失败（不影响下载）：%s", exc)

    def _fetch_bili_subtitles(
        self,
        project_id: str,
        aid: Any,
        cid: Any,
        mode: str = "human_then_ai",
        duration_ms: int = 0,
    ) -> dict[str, Any] | None:
        """下载复用 B 站逐句原始字幕：写库与 transcript.json/srt，保留 origin 与语言。"""
        try:
            aid_i, cid_i = int(aid), int(cid)
        except (TypeError, ValueError):
            return None
        prefer = list(getattr(self.cfg.collect, "prefer_subtitle_lang", None) or []) or [
            "zh-CN",
            "ai-zh",
        ]
        got = bili_subs_core.fetch_raw_segments(
            self._gateway,
            aid_i,
            cid_i,
            prefer,
            mode=mode,
            duration_ms=int(duration_ms or 0),
        )
        if not got:
            return None
        segments = list(got.get("segments") or [])
        if not segments:
            return None
        origin = str(got.get("origin") or "bili_human")
        lang = str(got.get("lang") or "")
        self._store_subtitles(project_id, segments, origin=origin, language=lang)
        return {
            "origin": origin,
            "language": lang,
            "lang": lang,
            "lang_doc": str(got.get("lang_doc") or ""),
            "is_ai": bool(got.get("is_ai")),
            "segments": len(segments),
            "line_count": int(got.get("line_count") or len(segments)),
        }

    def _fetch_youtube_subtitles(
        self, project_id: str, url: str, allow_auto: bool = False
    ) -> dict[str, Any] | None:
        """下载 YouTube 字幕并写 transcript，供下载 worker 跳过 Whisper。

        这是下载链路的"可复用字幕"出口：只处理字幕，不碰已经下好的视频。
        返回摘要给 worker 记日志；没有合适字幕轨时返回 None。
        """
        client = self._youtube_client()
        info = client.probe(url)
        track = youtube_core.select_track(
            info.tracks,
            original_language=info.language,
            allow_auto=bool(allow_auto),
        )
        if track is None:
            return None
        temp_dir = Path(tempfile.mkdtemp(prefix="wb-yt-dl-sub-"))
        try:
            subtitle_path = client.download_subtitle(url, track, temp_dir)
            segments = youtube_core.parse_subtitle_file(subtitle_path)
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)
        origin = "youtube_human" if not track.auto else "youtube_auto"
        self._store_subtitles(project_id, segments, origin=origin)
        return {
            "origin": origin,
            "language": track.language,
            "segments": len(segments),
        }

    # ------------------------------------------------------------- 总结（P2-07）
    #
    # 这一层的职责只有三件：**定素材、交给适配器、把产出入库**。
    # 提示词、分块预读、三轮回都在 bili_scribe.core.summarizer 里（P2-07 的验收
    # 要求就是"包装它"，不是重写它）。这里多做一件事：把每次产出都存成一个版本，
    # 因为总结是给人改的草稿，用户会想回去看上一版怎么写。

    def summary_roles(self) -> dict[str, Any]:
        # 载荷本身在模块级 `roles_payload`：CLI 的 `roles` 与打包版的 `--roles` 都要读它，
        # 而它们不该为了取一份只读名单去装配数据库和日志。这里保留一层委托，
        # **owner 仍然只有一个**，设置页读的也是这一份。
        return roles_payload(self.cfg)

    def summary_notes_stats(self) -> dict[str, Any]:
        """预读缓存的现状（↔ bs ``app/service.py:1512 notes_stats``）。

        让「省了多少」看得见：条目数、占用字节、目录，以及本次进程的命中/未命中。
        """
        return self.notes.stats()

    def summary_notes_clear(self) -> dict[str, Any]:
        """清空预读缓存（↔ bs ``app/service.py:1517 clear_notes``）。

        只删磁盘那一层：缓存是可以整个删掉的东西，下一次总结自己会重跑预读，产物不差
        分毫。内存里那份预读结果不动——它属于「正在打磨的那一版」，删了反而让下一轮
        多付一次预读的钱。
        """
        return {"removed": self.notes.clear()}

    def summary_prompt_list(self) -> dict[str, Any]:
        """包内提示词 txt 的清单：谁被绑成角色、谁只是躺在目录里等拍去向。

        设置页要的是"用户写的那一份到底生效了没有"，所以这里连 sha256 与字节数一起给
        （值由 prompt_source 现算，不在配置或前端里存副本）。
        """
        return {"prompts": prompt_source.manifest()}

    def _pick_model(self, spec: str, task: str) -> tuple[str, str]:
        """把界面上选的模型翻成 (服务商 id, 模型名)。空串＝跟随设置。"""
        raw = (spec or "").strip()
        if not raw:
            return "", ""
        provider, model = parse_model_spec(raw)
        if provider:
            card = find_provider(self.cfg.llm, provider)
            if card is None:
                raise WBError(
                    "VALIDATION",
                    f"没有这个服务商：{provider}",
                    "在 设置 → 模型 里添加这家，或刷新页面重选",
                )
            return card.id, model
        return "", model

    # ------------------------------------------------------------- 轻量总结
    #
    # 这两步把"不下载视频也能总结"接进来：先解析出 aid/cid 与字幕清单（probe），
    # 再取素材落成一个可总结的项目（prepare）。**取到素材之后的一切都与本地项目
    # 模式共用同一条路**——同一个 wb_transcript 表、同一个 transcript.json、
    # 同一个 summary.start 任务。复制一份总结逻辑是这里最容易犯的错：那会让
    # 两条路的产出（版本、成本账、发布草稿）慢慢长成两个东西。

    def _light_probe(self, url: str) -> dict[str, Any]:
        """解析链接 + 列字幕轨。**不建项目、不抓字幕**。

        为什么先分一步：用户要能看见"这条视频有哪些字幕"再决定用哪一条；也要能
        在未登录时**先看到**"需要登录"而不是点下去才报错。一次把两者都做完的话，
        未登录的用户连"这个视频有没有字幕"都问不出来。
        """
        raw = str(url or "").strip()
        if not raw:
            raise WBError("VALIDATION", "请先输入 av/BV 号、YouTube 链接或本地字幕")
        if youtube_core.is_youtube_url(raw):
            return self._light_probe_youtube(raw)
        res = self._resolver.resolve(raw)
        items = [item.to_payload() for item in res.items]
        # Resolver 对合集返回整季，这是下载器需要的形状；轻量总结只处理用户
        # 输入的那一条。按输入里的 BV/av 找 items 里的对应项，绝不能拿 items[0]：
        # 合集里的第二集会被错拿成第一集的 cid，字幕与总结内容就会对不上。
        selected = items[0] if items else {}
        wanted_kind = ""
        wanted_value = ""
        try:
            wanted_kind, wanted_value, _ = resolver_mod.identify(raw)
        except WBError:
            pass
        if items and wanted_kind == "bv" and wanted_value:
            hit = next(
                (
                    item
                    for item in items
                    if str(item.get("bvid") or "").lower() == wanted_value.lower()
                ),
                None,
            )
            if hit is not None:
                selected = hit
        elif items and wanted_kind == "av" and wanted_value:
            hit = next(
                (item for item in items if str(item.get("aid") or "") == str(wanted_value)),
                None,
            )
            if hit is not None:
                selected = hit
        aid = int(selected.get("aid") or 0)
        cid = int(selected.get("cid") or 0)
        logged_in = False
        subtitles: list[dict[str, Any]] = []
        note = ""
        if aid and cid:
            logged_in = bool(self._gateway.is_logged_in())
            subtitles, note = bili_subs_core.list_tracks(self._gateway, aid, cid)
        else:
            note = "这个链接里没有可用的稿件"
        return {
            "raw": raw,
            "kind": res.kind,
            "title": str(selected.get("title") or res.title or ""),
            "up_name": res.up_name,
            "up_mid": int(res.up_mid or 0),
            "collection_title": res.collection_title,
            "page_count": len(items) or 1,
            "bvid": str(selected.get("bvid") or ""),
            "aid": aid,
            "cid": cid,
            "page": int(selected.get("page") or 1),
            "duration_ms": int(selected.get("duration_ms") or 0),
            "collection_index": selected.get("collection_index"),
            "part_title": str(selected.get("part_title") or ""),
            "items": items,
            "logged_in": logged_in,
            "subtitles": subtitles,
            "note": note,
            "platform": "bilibili",
            "external_id": "",
            "source_url": raw,
            "chapters": [],
            "subtitles_auto_only": False,
        }

    def _youtube_client(self) -> youtube_core.YouTubeClient:
        return youtube_core.YouTubeClient(
            cookies_file=str(self.cfg.download.youtube_cookies_file or ""),
            proxy=str(self.cfg.download.proxy or ""),
            yt_dlp_path=str(self.cfg.download.yt_dlp_path or ""),
        )

    def _light_probe_youtube(self, raw: str) -> dict[str, Any]:
        """YouTube 轻量探测：只跑 yt-dlp 元信息，不下载任何媒体。"""
        info = self._youtube_client().probe(raw)
        tracks = [track.to_payload() for track in info.tracks]
        if info.kind == "playlist" and info.entries:
            first = info.entries[0]
            selected: dict[str, Any] = {
                "title": first.get("title") or info.title,
                "bvid": "",
                "aid": 0,
                "cid": 0,
                "page": 1,
                "duration_ms": int(first.get("duration_ms") or 0),
                "collection_index": 0,
                "part_title": "",
                "platform": "youtube",
                "external_id": first.get("external_id") or "",
                "source_url": first.get("url") or raw,
                "chapters": [],
                "subtitles": [],
                "subtitles_auto_only": False,
            }
            items = [
                {
                    "bvid": "",
                    "aid": 0,
                    "cid": 0,
                    "page": index + 1,
                    "title": entry.get("title") or "",
                    "part_title": "",
                    "page_count": len(info.entries),
                    "duration_ms": int(entry.get("duration_ms") or 0),
                    "collection_index": index,
                    "cover": entry.get("cover") or "",
                    "platform": "youtube",
                    "external_id": entry.get("external_id") or "",
                    "source_url": entry.get("url") or "",
                    "chapters": [],
                    "subtitles": [],
                    "subtitles_auto_only": False,
                }
                for index, entry in enumerate(info.entries)
            ]
        else:
            selected = {
                "title": info.title,
                "bvid": "",
                "aid": 0,
                "cid": 0,
                "page": 1,
                "duration_ms": info.duration_ms,
                "collection_index": None,
                "part_title": "",
                "platform": "youtube",
                "external_id": info.video_id,
                "source_url": youtube_core.canonical_url(info.video_id),
                "chapters": info.chapters,
                "subtitles": tracks,
                "subtitles_auto_only": info.auto_only,
            }
            items = [selected]
        return {
            "raw": raw,
            "kind": info.kind,
            "title": str(selected.get("title") or info.title),
            "up_name": info.channel,
            "up_mid": 0,
            "collection_title": info.title if info.kind == "playlist" else "",
            "page_count": len(items) or 1,
            "bvid": "",
            "aid": 0,
            "cid": 0,
            "page": 1,
            "duration_ms": int(selected.get("duration_ms") or 0),
            "collection_index": selected.get("collection_index"),
            "part_title": "",
            "items": items,
            "logged_in": bool(str(self.cfg.download.youtube_cookies_file or "").strip()),
            "subtitles": tracks,
            "subtitles_human": [track for track in tracks if not track.get("auto")],
            "subtitles_auto": [track for track in tracks if track.get("auto")],
            "subtitles_auto_only": info.auto_only,
            "note": "只有自动字幕：默认走 Whisper，可打开「复用自动字幕」开关"
            if info.auto_only
            else "",
            "platform": "youtube",
            "external_id": str(selected.get("external_id") or ""),
            "source_url": str(selected.get("source_url") or raw),
            "chapters": list(selected.get("chapters") or []),
        }

    def _light_project(
        self,
        *,
        bvid: str,
        aid: int,
        cid: int,
        page: int,
        title: str,
        up_name: str,
        up_mid: int,
        collection_title: str,
        collection_index: int | None,
        part_title: str,
        url: str,
        platform: str = "bilibili",
        external_id: str = "",
        source_url: str = "",
    ) -> tuple[dict[str, Any], bool]:
        """找到或建出这条视频的项目行，返回 ``(project, reused)``。

        **去重只有一个入口**：``project_find_by_bvid``。下载 worker 也用它，所以
        "轻量总结过的视频后来又下载了"与"下载过的视频又来轻量总结"落到同一行，
        不会出现两条记录抢同一份字幕。

        **为什么也写 sidecar**：``layout.allocate`` 靠 ``source.wb.json`` 判"这个目录
        是不是同一集"。写了它，之后真的去下载这一集时会**复用**这个目录；不写就会
        在旁边多出一个 " (2)" 的空目录，两份字幕各说各话。
        """
        if str(platform or "").lower() == "youtube":
            found = (
                self.repo.project_find_by_external(platform, external_id) if external_id else None
            )
            if found:
                return found, True
        elif bvid:
            found = self.repo.project_find_by_bvid(bvid, cid)
            if found:
                return found, True
        else:
            # 没有 bvid（只给了一份 srt）：目录就是身份。这里必须先查**没被避让过**的
            # 那个路径——allocate 发现目录存在会直接给出 " (2)"，拿它查库永远查不到
            # 上一行，同一个文件选两次就长出两个项目。
            base = layout_mod.base_root(
                self.cfg.media_root,
                up_name=up_name,
                title=title,
                collection_title=collection_title,
                part_index=page if page > 1 else None,
                part_title=part_title,
            )
            found = self.repo.project_find_by_root(str(base))
            if found:
                return found, True
        spot = layout_mod.allocate(
            self.cfg.media_root,
            up_name=up_name,
            title=title,
            collection_title=collection_title,
            part_index=page if page > 1 else None,
            part_title=part_title,
            bvid=bvid,
            cid=cid,
            platform=platform,
            external_id=external_id,
        )
        root = Path(str(spot.root))
        root.mkdir(parents=True, exist_ok=True)
        try:
            layout_mod.write_sidecar(
                spot,
                layout_mod.build_sidecar(
                    bvid=bvid,
                    platform=platform,
                    external_id=external_id,
                    source_url=source_url or url,
                    aid=aid,
                    cid=cid,
                    page=page,
                    title=title,
                    up=up_name,
                    collection=collection_title,
                    url=url,
                    extra={"light": True},
                ),
            )
        except OSError as exc:  # pragma: no cover - 目录不可写时不该挡住总结
            self.events.toast(f"侧车文件写入失败：{exc}", "warning")
        project = self.repo.project_create(
            title=title or bvid or "未命名视频",
            # 有 bvid 就是「轻量」——它在库页归到未分组，因为它确实是一条 B站视频；
            # 没有 bvid（只给了一份 srt）就是本地素材，归本地分组才对得上它的身份。
            source_kind=(
                "youtube_light"
                if str(platform or "").lower() == "youtube"
                else ("bili_light" if bvid else "local")
            ),
            bvid=bvid,
            platform=platform,
            external_id=external_id,
            source_url=source_url or url,
            aid=aid,
            cid=cid,
            page_no=page,
            up_mid=up_mid,
            up_name=up_name,
            collection_title=collection_title,
            collection_index=collection_index,
            root_dir=str(root),
            stage="subtitle",
        )
        return project, False

    def _existing_with_subtitles(self, bvid: str, cid: int | None) -> dict[str, Any] | None:
        """这条视频已经有项目、而且已经有字幕，就返回它。

        **只认「不是轻量项目」的那一类**：轻量项目本身就是「只有字幕、没有视频」，
        它被再次命中时应当照常重取一次（用户可能换了字幕轨），而不是被当成
        「已有本地项目」挡回去。
        """
        if not bvid:
            return None
        found = self.repo.project_find_by_bvid(bvid, cid)
        if not found:
            return None
        if str(found.get("source_kind") or "") == "bili_light":
            return None
        row = self.repo.transcript_get(str(found.get("id") or "")) or {}
        if not row.get("segments"):
            return None
        root = Path(str(found.get("root_dir") or ""))
        if not (root / "transcript.json").is_file():
            # 库里有行、盘上没有文件 ⇒ 页面会判 has_transcript=false，那条总结点不动。
            # 这种项目按「还没有字幕」处理，让这次轻量总结把它补齐。
            return None
        return found

    @staticmethod
    def _light_payload(
        project: dict[str, Any],
        *,
        origin: str,
        segments: int,
        duration_ms: int,
        reused: bool,
        encoding: str = "",
        warnings: list[str] | None = None,
    ) -> dict[str, Any]:
        """两个出口（复用 / 新取）共用的返回形状——写两遍必然会漂。"""
        return {
            "project_id": str(project.get("id") or ""),
            "title": str(project.get("title") or ""),
            "origin": origin,
            "segments": int(segments or 0),
            "duration_sec": round(int(duration_ms or 0) / 1000.0, 1),
            "reused": bool(reused),
            "encoding": encoding,
            "warnings": list(warnings or []),
            "platform": str(project.get("platform") or "bilibili"),
            "external_id": str(project.get("external_id") or ""),
        }

    def _light_prepare_youtube(
        self, raw: str, *, lang: str = "", use_auto_subtitle: bool = False
    ) -> dict[str, Any]:
        """YouTube 轻量链路：只拉字幕、不下载视频；无字幕才提示走 Whisper。"""
        client = self._youtube_client()
        info = client.probe(raw)
        target_url = raw
        selected_title = info.title
        selected_id = info.video_id
        collection_title = ""
        collection_index: int | None = None
        if info.kind == "playlist" and info.entries:
            first = info.entries[0]
            target_url = str(first.get("url") or raw)
            selected_title = str(first.get("title") or info.title)
            selected_id = str(first.get("external_id") or info.video_id)
            collection_title = info.title
            collection_index = 0
            info = client.probe(target_url)
        preferred = youtube_core.find_track(info.tracks, lang)
        if preferred is not None and preferred.auto and not use_auto_subtitle:
            raise WBError(
                "VALIDATION",
                "手选的这条是自动字幕。默认走 Whisper；要直接复用自动字幕，",
                "请打开「复用自动字幕」开关后重试",
                msg_code="err.YT_AUTO_ONLY",
            )
        track = youtube_core.select_track(
            info.tracks,
            original_language=info.language,
            preferred_lang=lang,
            allow_auto=bool(use_auto_subtitle),
        )
        if track is None:
            if info.auto_only:
                raise WBError(
                    "VALIDATION",
                    "这个 YouTube 视频只有自动字幕。默认走 Whisper；要直接复用自动字幕，",
                    "请打开「复用自动字幕」开关后重试",
                    msg_code="err.YT_AUTO_ONLY",
                )
            raise WBError("NOT_FOUND", "这个 YouTube 视频没有可用字幕轨", raw)
        temp_dir = Path(tempfile.mkdtemp(prefix="wb-yt-sub-"))
        try:
            subtitle_path = client.download_subtitle(target_url, track, temp_dir)
            segments = youtube_core.parse_subtitle_file(subtitle_path)
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)
        origin = "youtube_human" if not track.auto else "youtube_auto"
        project, reused = self._light_project(
            bvid="",
            aid=0,
            cid=0,
            page=1,
            title=selected_title,
            up_name=info.channel,
            up_mid=0,
            collection_title=collection_title,
            collection_index=collection_index,
            part_title="",
            url=raw,
            platform="youtube",
            external_id=selected_id,
            source_url=target_url,
        )
        project_id = str(project.get("id") or "")
        self._store_subtitles(project_id, segments, origin=origin)
        return self._light_payload(
            project,
            origin=origin,
            segments=len(segments),
            duration_ms=int(info.duration_ms or 0),
            reused=reused,
            encoding="",
            warnings=["已使用 YouTube 自动字幕，未重新跑 Whisper"] if track.auto else [],
        )

    def _light_prepare(
        self,
        url: str = "",
        lang: str = "",
        path: str = "",
        use_auto_subtitle: bool = False,
    ) -> dict[str, Any]:
        """拿到素材并落成一个可总结的项目。返回给页面的只是"可以开始总结了"。"""
        file_path = str(path or "").strip()
        raw = str(url or "").strip()
        if not file_path and not raw:
            raise WBError("VALIDATION", "输入 av/BV 号，或选一个字幕文件")
        # 文件这条路不强制解析链接：用户可能压根没有视频，只有一份别人给的字幕。
        # 所以链接解析失败**不拦**——它只用来把标题和时长补得好看一点。为了一个锦上添花
        # 的元信息，把用户手上那份字幕挡在门外，是最不值得的失败方式。
        info: dict[str, Any] = {}
        if raw and youtube_core.is_youtube_url(raw):
            return self._light_prepare_youtube(raw, lang=lang, use_auto_subtitle=use_auto_subtitle)
        if raw:
            try:
                info = self._light_probe(raw)
            except WBError:
                if not file_path:
                    raise
                info = {}
        if file_path:
            title = str(info.get("title") or "") or Path(file_path).stem
            try:
                blob = Path(file_path).read_bytes()
            except OSError as exc:
                raise WBError("IO", f"读不了这个字幕文件：{exc}", file_path) from exc
            segments, warnings, encoding = summary_source_mod.segments_from_srt(
                blob, duration_ms=int(info.get("duration_ms") or 0)
            )
            origin = "user_srt"
        else:
            aid = int(info.get("aid") or 0)
            cid = int(info.get("cid") or 0)
            if not aid or not cid:
                raise WBError("BILI_ERROR", "这个链接里没有可用的稿件", raw)
            title = str(info.get("title") or "")
            # 先看这条视频是不是已经有项目、而且已经有字幕。**这一步必须在抓取之前**：
            # 已经花过 ASR 时间的本地项目，不该因为我们多点了一次就去请求平台接口——
            # 那既不省钱也不安全（一次没必要的网络往返），而且抓回来还得再判一次要不要覆盖。
            existing = self._existing_with_subtitles(str(info.get("bvid") or ""), cid)
            if existing:
                return self._light_payload(
                    existing,
                    origin=summary_source_mod.origin_of(existing),
                    segments=len(
                        (self.repo.transcript_get(str(existing.get("id"))) or {}).get("segments")
                        or []
                    ),
                    duration_ms=int(info.get("duration_ms") or 0),
                    reused=True,
                    encoding="",
                    warnings=["这条视频已有本地项目，直接用它自己的字幕，没有重新抓取"],
                )
            got = bili_subs_core.fetch(
                self._gateway,
                aid,
                cid,
                self.cfg.collect.prefer_subtitle_lang,
                lang=lang,
                duration_ms=int(info.get("duration_ms") or 0),
            )
            segments = got["segments"]
            warnings = []
            encoding = ""
            origin = str(got["origin"])

        project, reused = self._light_project(
            bvid=str(info.get("bvid") or ""),
            aid=int(info.get("aid") or 0),
            cid=int(info.get("cid") or 0),
            page=int(info.get("page") or 1),
            title=title,
            up_name=str(info.get("up_name") or ""),
            up_mid=int(info.get("up_mid") or 0),
            collection_title=str(info.get("collection_title") or ""),
            collection_index=info.get("collection_index"),
            part_title=str(info.get("part_title") or ""),
            url=raw or file_path,
            platform=str(info.get("platform") or "bilibili"),
            external_id=str(info.get("external_id") or ""),
            source_url=str(info.get("source_url") or raw or file_path),
        )
        project_id = str(project.get("id") or "")
        # 走到这里说明手上是刚取到的素材。已有本地项目那一支在上面就早退了，
        # 所以这里不需要再判一次「要不要覆盖」——两处都判会让后来的人以为判据有两条。
        self._store_subtitles(project_id, segments, origin=origin)
        return self._light_payload(
            project,
            origin=origin,
            segments=len(segments),
            duration_ms=int(info.get("duration_ms") or 0),
            reused=reused,
            encoding=encoding,
            warnings=list(warnings),
        )

    def summary_models(self) -> dict[str, Any]:
        """列出总结能选的模型：所有服务商卡里的模型 + 当前的默认选择。"""
        items: list[dict[str, Any]] = []
        for card in self.cfg.llm.providers or []:
            for name in card.models or []:
                items.append(
                    {
                        "spec": f"{card.id}/{name}",
                        "provider": card.id,
                        "provider_name": card.name or card.id,
                        "model": name,
                    }
                )
        card_default, model_default = resolve_task_model(self.cfg.llm, "summary")
        default = ""
        if card_default is not None and model_default:
            default = f"{card_default.id}/{model_default}"
        return {"items": items, "default": default, "configured": bool(items)}

    def summary_start(
        self,
        project_id: str = "",
        role: str = "",
        danmaku: list[str] | None = None,
        model: str = "",
        use_danmaku: bool | None = None,
        extra_prompt: bool | None = None,
        summary_language: str = "",
    ) -> dict[str, Any]:
        if not project_id:
            raise WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        # 语言值在这里就挡，理由同 TranscribeStartParams._check_language：非法值一旦
        # 进了 jobs 队列，用户看到的是一条 PROCESS_FAILED 的"假失败"，而不是一句
        # "这个值不认识"。空串是合法输入（＝按配置/界面走），不在这里展开。
        want_language = str(summary_language or "").strip()
        if want_language and want_language not in SUMMARY_LANGUAGES:
            raise WBError(
                "VALIDATION",
                f"summary_language 只能是 {SUMMARY_LANGUAGES} 之一，收到：{summary_language!r}",
            )
        project = self.repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "找不到这个项目")
        row = self.repo.transcript_get(project_id)
        if not row or not (row.get("segments") or []):
            raise WBError(
                "CONFLICT",
                "这条视频还没有字幕，先转录",
                "总结只用素材里的信息；没有字幕就没有素材可用",
            )
        provider_id, model_name = self._pick_model(model, "summary")
        client = self._llm_client_for(provider_id, task="summary", model=model_name)
        if not client.configured:
            raise WBError(
                "LLM_NOT_CONFIGURED",
                "还没有配置大模型",
                "在 设置 → 模型 里填好地址与密钥再来",
            )
        # 角色取值收敛到唯一去处：显式提交的退役值/未知值在这里就抛，文案用权威层原话；
        # 配置里的退役值回落默认角色，回落原因随 payload 交给任务日志（RPC 这层没有日志）。
        # 原来这里跟着一段 `picked not in ROLE_KEYS → 没有这个角色：X` 的预校验，它排在
        # 适配层兜底前面，把「配置写着 standard」的用户直接挡在门外——那是死路，删掉。
        picked, role_notice = summarizer.resolve_role(role, self.cfg.llm.role)
        job = self.jobs.submit(
            "summary.run",
            project_id,
            {
                "project_id": project_id,
                "kind": "fresh",
                "role": picked,
                "role_notice": role_notice,
                "danmaku": [str(item) for item in (danmaku or [])][:400],
                "use_danmaku": use_danmaku,
                # None 与 False 在 jobs 里是两种状态（见 SummaryStartParams 那段），
                # 所以这里原样带过去，不在这里折成 bool。
                "extra_prompt": extra_prompt,
                # 空串＝任务里按配置/界面解析；非空已经在上面校验过了。
                "summary_language": want_language,
                "model": client.model,
                "provider": provider_id,
            },
        )
        return {
            "job": job,
            "role": picked,
            "model": client.model,
            "provider": provider_id,
            "segments": len(row.get("segments") or []),
        }

    def summary_get(self, id: str = "", summary_id: str = "") -> dict[str, Any]:
        """读一版总结。

        ``id`` 是项目 id。不传 ``summary_id`` 时读当前版（库里的当前指针）；
        传了则只读那一版——**不移动当前指针**，供界面预览历史版本。
        """
        project_id = id
        if not project_id:
            raise WBError("VALIDATION", "缺少项目 id", msg_code="err.MISSING_PROJECT_ID")
        latest = self.repo.summary_latest(project_id)
        versions = self.repo.summary_list(project_id, limit=50)
        target = latest
        if summary_id:
            target = self.repo.summary_get(summary_id)
            if not target:
                raise WBError("NOT_FOUND", "找不到这一版总结", msg_code="err.SUMMARY_NOT_FOUND")
            if str(target.get("project_id") or "") != project_id:
                raise WBError(
                    "VALIDATION",
                    "这一版总结不属于这个项目",
                    msg_code="err.SUMMARY_VERSION_MISMATCH",
                )
        project = self.repo.project_get(project_id) or {}
        return {
            "found": bool(target),
            "summary": target or {},
            "versions": _version_rows(versions),
            "totals": _usage_totals(versions),
            "current_id": str((latest or {}).get("id") or ""),
            "danmaku": self._danmaku_status(project),
        }

    def _danmaku_status(self, project: dict[str, Any]) -> dict[str, Any]:
        """只读探测项目弹幕状态；**不发起任何网络请求**（summary.get 要秒开/离线可用）。"""
        cfg = self.cfg.collect.danmaku
        enabled = bool(getattr(cfg, "enabled", False))
        root = str(project.get("root_dir") or "")
        cache = danmaku_core.read_cache(root) if root else None
        local_items = danmaku_core.read_local_xml(root) if root and not cache else []
        count = len(cache.get("items") or []) if cache else len(local_items)
        can_fetch = bool(str(project.get("bvid") or "").strip() and project.get("cid"))
        if cache:
            source, note = "cache", f"已缓存 {count} 条弹幕"
        elif local_items:
            source, note = "local_xml", f"发现同目录弹幕文件，共 {count} 条，生成时自动使用"
        elif can_fetch:
            source, note = "bilibili", "生成时自动抓取 B 站弹幕"
        else:
            source, note = "none", "本地视频无 B 站弹幕"
        if not enabled:
            note = f"自动弹幕已关闭；{note}"
        return {
            "available": bool(count),
            "count": count,
            "cached": bool(cache),
            "can_fetch": can_fetch,
            "enabled": enabled,
            "source": source,
            "note": note,
        }

    def summary_versions(self, id: str = "") -> dict[str, Any]:
        if not id:
            raise WBError("VALIDATION", "缺少项目 id", msg_code="err.MISSING_PROJECT_ID")
        rows = self.repo.summary_list(id, limit=100)
        return {"versions": _version_rows(rows)}

    def summary_refine(
        self,
        project_id: str = "",
        requirement: str = "",
        role: str = "",
        summary_id: str = "",
        model: str = "",
    ) -> dict[str, Any]:
        if not project_id:
            raise WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        demand = (requirement or "").strip()
        if len(demand) < 4:
            raise WBError(
                "VALIDATION",
                "说一下你想怎么改（至少几个字）",
                msg_code="err.SUMMARY_REFINE_PROMPT_REQUIRED",
            )
        project = self.repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "找不到这个项目")
        row = self.repo.transcript_get(project_id)
        if not row or not (row.get("segments") or []):
            raise WBError(
                "CONFLICT", "这条视频还没有字幕，先转录", msg_code="err.TRANSCRIPT_REQUIRED"
            )
        base = (
            self.repo.summary_get(summary_id)
            if summary_id
            else self.repo.summary_latest(project_id)
        )
        if not base:
            raise WBError(
                "CONFLICT", "还没有总结，先生成一版再改", msg_code="err.SUMMARY_REQUIRED_FOR_REFINE"
            )
        provider_id, model_name = self._pick_model(model, "summary")
        if not provider_id and not model_name:
            # 没指定就用这一版当初用的模型，别悄悄换成别的
            previous = str(base.get("model") or "")
            if previous:
                model_name = previous
        client = self._llm_client_for(provider_id, task="summary", model=model_name)
        if not client.configured:
            raise WBError(
                "LLM_NOT_CONFIGURED", "还没有配置大模型", msg_code="err.LLM_NOT_CONFIGURED"
            )
        # 上一版存的 role 属于 fallback（那次不是用户此刻的选择）：退役就回落并留痕。
        picked, role_notice = summarizer.resolve_role(
            role, str(base.get("role") or "") or self.cfg.llm.role
        )
        job = self.jobs.submit(
            "summary.run",
            project_id,
            {
                "project_id": project_id,
                "kind": "refine",
                "role": str(picked),
                "role_notice": role_notice,
                "requirement": demand,
                "previous_id": str(base.get("id") or ""),
                "model": client.model,
                "provider": provider_id,
            },
        )
        return {"job": job, "requirement": demand, "base": base.get("version")}

    def summary_restore(self, project_id: str = "", summary_id: str = "") -> dict[str, Any]:
        """把旧版设为当前版：只移动当前指针，不新增版本，历史仍全部保留。"""
        if not project_id or not summary_id:
            raise WBError(
                "VALIDATION",
                "缺少 project_id 或 summary_id",
                msg_code="err.MISSING_PROJECT_ID",
            )
        old = self.repo.summary_get(summary_id)
        if not old:
            raise WBError("NOT_FOUND", "找不到这一版总结", msg_code="err.SUMMARY_NOT_FOUND")
        if str(old.get("project_id") or "") != project_id:
            raise WBError(
                "VALIDATION", "这一版不属于这个项目", msg_code="err.SUMMARY_VERSION_MISMATCH"
            )
        self.repo.summary_set_current(project_id, str(old.get("id") or ""), "video")
        self._write_summary_files(project_id, old)
        return {"summary": old, "restored_from": old.get("version")}

    # ------------------------------------------------------- D4 知识出口
    #
    # 导出笔记包是三件事的组合：读一版总结（不改库）、按时间线抽几张图、
    # 把 Markdown + 图片写成一个自包含目录或 zip。所有落盘逻辑在
    # core/note_export.py，这里只负责取数与把失败翻译成带语义码的 WBError。

    def summary_export(
        self,
        project_id: str = "",
        collection_id: str = "",
        summary_id: str = "",
        include_frames: bool = True,
        max_frames: int = note_export.DEFAULT_FRAME_COUNT,
        format: str = "folder",
        out_dir: str = "",
    ) -> dict[str, Any]:
        """D4：导出一版单集总结或一份合集综述为 Obsidian 笔记包。"""
        has_project = bool(str(project_id or "").strip())
        has_collection = bool(str(collection_id or "").strip())
        if has_project == has_collection:
            raise WBError(
                "VALIDATION", "单集导出与合集导出只能二选一", msg_code="err.SUMMARY_EXPORT_TARGET"
            )
        if has_collection:
            return self._export_collection_notes(
                collection_id=collection_id,
                summary_id=summary_id,
                format=format,
                out_dir=out_dir,
            )
        return self._export_project_notes(
            project_id=project_id,
            summary_id=summary_id,
            include_frames=include_frames,
            max_frames=max_frames,
            format=format,
            out_dir=out_dir,
        )

    def _notes_export_base(self, root: str = "", out_dir: str = "") -> Path:
        """笔记包根目录：显式选择优先，否则配置 export_dir，最后项目/媒体根下 export/notes。"""
        raw = str(out_dir or "").strip()
        if raw:
            expanded = os.path.expandvars(os.path.expanduser(raw))
            if not os.path.isabs(expanded):
                raise WBError(
                    "VALIDATION",
                    "导出目录要给绝对路径",
                    raw,
                    msg_code="err.SUMMARY_EXPORT_OUT_DIR",
                )
            if expanded.startswith("\\\\?\\") or expanded.startswith("\\\\.\\"):
                raise WBError(
                    "VALIDATION",
                    "导出目录不能是设备路径",
                    raw,
                    msg_code="err.SUMMARY_EXPORT_OUT_DIR",
                )
            target = Path(os.path.abspath(expanded))
            if target.exists() and not target.is_dir():
                raise WBError(
                    "VALIDATION",
                    "导出目录指向的是一个文件",
                    str(target),
                    msg_code="err.SUMMARY_EXPORT_OUT_DIR",
                )
            norm = os.path.normcase(str(target))
            in_roots = any(is_within(item, str(target)) for item in self._allowed_roots())
            under_project = bool(root) and is_within(root, str(target))
            if not (in_roots or under_project or norm in self._picked_dirs):
                raise WBError(
                    "VALIDATION",
                    "导出目录要在工作区内，或者用「选择目录」按钮选一次",
                    str(target),
                    msg_code="err.SUMMARY_EXPORT_OUT_DIR",
                )
            try:
                target.mkdir(parents=True, exist_ok=True)
            except OSError as exc:
                raise WBError(
                    "IO",
                    f"导出目录不可用：{exc}",
                    str(target),
                    msg_code="err.SUMMARY_EXPORT_OUT_DIR",
                ) from exc
            ensure_free_space(target, 1_048_576)
            return target
        export_root = str(self.cfg.export_dir or "").strip()
        if export_root:
            base = Path(export_root) / "notes"
        else:
            anchor = str(root or "").strip() or str(self.cfg.media_root)
            base = Path(anchor) / "export" / "notes"
        try:
            base.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            raise WBError(
                "IO",
                f"导出目录不可用：{exc}",
                str(base),
                msg_code="err.SUMMARY_EXPORT_OUT_DIR",
            ) from exc
        ensure_free_space(base, 1_048_576)
        return base

    def _export_project_notes(
        self,
        *,
        project_id: str,
        summary_id: str,
        include_frames: bool,
        max_frames: int,
        format: str,
        out_dir: str,
    ) -> dict[str, Any]:
        project = self.repo.project_get(str(project_id or "").strip())
        if not project:
            raise WBError(
                "NOT_FOUND",
                "找不到这个项目",
                str(project_id),
                msg_code="err.SUMMARY_EXPORT_NOT_FOUND",
            )
        if str(summary_id or "").strip():
            row = self.repo.summary_get(str(summary_id))
            if not row or str(row.get("scope") or "video") != "video":
                raise WBError(
                    "NOT_FOUND",
                    "找不到这一版总结",
                    str(summary_id),
                    msg_code="err.SUMMARY_EXPORT_NO_SUMMARY",
                )
            if str(row.get("project_id") or "") != str(project_id):
                raise WBError(
                    "VALIDATION", "这一版总结不属于这个项目", msg_code="err.SUMMARY_EXPORT_TARGET"
                )
        else:
            row = self.repo.summary_latest(str(project_id))
        if not row:
            raise WBError(
                "NOT_FOUND",
                "这个项目还没有可导出的总结",
                str(project_id),
                msg_code="err.SUMMARY_EXPORT_NO_SUMMARY",
            )
        content = dict(row.get("content") or {})
        timeline = note_export.normalize_timeline(content.get("timeline"))
        selected = (
            note_export.select_export_timestamps(timeline, int(max_frames))
            if include_frames
            else []
        )
        sources = [
            asset
            for asset in self.repo.asset_list(str(project_id))
            if asset.get("kind") == "source" and str(asset.get("path") or "").strip()
        ]
        duration_sec = 0
        if sources:
            try:
                duration_sec = int(sources[0].get("duration_ms") or 0) // 1000
            except (TypeError, ValueError):
                duration_sec = 0
        base = self._notes_export_base(str(project.get("root_dir") or ""), out_dir)
        staging = Path(tempfile.mkdtemp(prefix=".wb-note-", dir=str(base)))
        frame_map: dict[int, str] = {}
        notes: list[str] = []
        note_code = ""
        packaged: dict[str, Any] = {}
        try:
            result: dict[str, Any] | None = None
            if include_frames and selected:
                assets_dir = staging / "assets"
                if sources:
                    source_path = str(sources[0].get("path") or "")
                    if Path(source_path).is_file():
                        try:
                            result = frames_core.extract_at_timestamps(
                                self._ffmpeg,
                                source_path,
                                [node.seconds for node in selected if node.seconds is not None],
                                assets_dir,
                                width=frames_core.EXPORT_FRAME_WIDTH,
                                quality=frames_core.EXPORT_FRAME_QUALITY,
                            )
                        except Exception as exc:  # noqa: BLE001 - 抽帧失败降级成纯文本
                            notes.append(f"本地抽帧失败：{exc}")
                    else:
                        notes.append("源视频文件不在盘上，改用缓存或纯文本")
                else:
                    notes.append("这个项目没有源视频，改用缓存或纯文本")
                if not result or not result.get("frames"):
                    bvid = str(project.get("bvid") or "").strip()
                    if bvid:
                        cache_dir = Path(str(self.cfg.cache_root)) / "frames" / bvid
                        cached = frames_core.copy_from_videoshot_cache(
                            cache_dir,
                            [node.seconds for node in selected if node.seconds is not None],
                            assets_dir,
                        )
                        if cached.get("frames"):
                            result = cached
                            note_code = "summary.export.note.cache"
                        else:
                            notes.extend(cached.get("notes") or [])
                if result and result.get("frames"):
                    notes.extend(result.get("notes") or [])
                    for item in result["frames"]:
                        try:
                            slot = int(item.get("index") or 0) - 1
                        except (TypeError, ValueError):
                            continue
                        if 0 <= slot < len(selected):
                            frame_map[selected[slot].index] = str(item.get("filename") or "")
                    if len(frame_map) < len(selected) and not note_code:
                        note_code = "summary.export.note.partialFrames"
                else:
                    note_code = (
                        "summary.export.note.noSource"
                        if not sources
                        else "summary.export.note.noFrames"
                    )
            elif include_frames and not selected:
                notes.append("这一版没有可用的时间线节点，未抽取截图")
                note_code = "summary.export.note.noTimeline"
            markdown = note_export.build_note_markdown(
                project=project,
                row=row,
                content=content,
                timeline=timeline,
                frames=frame_map,
                duration_sec=duration_sec,
            )
            asset_paths = [
                str(item.get("path") or "")
                for item in (result.get("frames") if result else []) or []
                if item.get("path")
            ]
            packaged = note_export.write_note_package(
                base_dir=base,
                title=str(project.get("title") or ""),
                markdown=markdown,
                assets=asset_paths,
                format=format,
            )
        finally:
            shutil.rmtree(staging, ignore_errors=True)
        return {
            "target": "project",
            "scope": "project",
            "summary_id": str(row.get("id") or ""),
            "version": int(row.get("version") or 0),
            "title": packaged.get("title") or str(project.get("title") or ""),
            "path": packaged.get("path") or "",
            "markdown_path": packaged.get("markdown_path") or "",
            "format": packaged.get("format") or format,
            "frames": len(frame_map),
            "frames_count": len(frame_map),
            "degraded": bool(include_frames and not frame_map),
            "assets": int(packaged.get("assets") or 0),
            "bytes": int(packaged.get("bytes") or 0),
            "notes": notes,
            "note_code": note_code,
        }

    def _export_collection_notes(
        self,
        *,
        collection_id: str,
        summary_id: str,
        format: str,
        out_dir: str,
    ) -> dict[str, Any]:
        key = str(collection_id or "").strip()
        title = key
        record = self.repo.collection_get(key)
        if record is None:
            lookup_id = self.repo.collection_id_for(key)
            record = self.repo.collection_get(lookup_id)
        if record:
            title = str(record.get("title") or key).strip()
            resolved_id = str(record.get("id") or self.repo.collection_id_for(title))
        else:
            resolved_id = self.repo.collection_id_for(title)
        if str(summary_id or "").strip():
            row = self.repo.summary_get(str(summary_id))
            if not row or str(row.get("scope") or "") != "collection":
                raise WBError(
                    "NOT_FOUND",
                    "找不到这一版合集综述",
                    str(summary_id),
                    msg_code="err.SUMMARY_EXPORT_NO_COLLECTION",
                )
            if str(row.get("collection_id") or "") != resolved_id:
                raise WBError(
                    "VALIDATION", "这一版综述不属于这个合集", msg_code="err.SUMMARY_EXPORT_TARGET"
                )
        else:
            row = self.repo.collection_summary_latest(resolved_id)
        if not row:
            raise WBError(
                "NOT_FOUND",
                "这个合集还没有可导出的综述",
                title,
                msg_code="err.SUMMARY_EXPORT_NO_COLLECTION",
            )
        children = self._collection_children(title)
        entries: list[dict[str, Any]] = []
        for entry in children:
            project = dict(entry.get("project") or {})
            summary = dict(entry.get("summary") or {})
            child_content = dict(summary.get("content") or {})
            entries.append(
                {
                    "title": str(project.get("title") or ""),
                    "url": note_export.source_url_for(project),
                    "one_line": str(child_content.get("one_line") or ""),
                }
            )
        root = str((record or {}).get("root_dir") or "") or self._collection_root(children)
        base = self._notes_export_base(root, out_dir)
        markdown = note_export.build_collection_markdown(
            collection=dict(record or {"title": title}),
            row=row,
            children=entries,
        )
        packaged = note_export.write_note_package(
            base_dir=base,
            title=title or "合集综述",
            markdown=markdown,
            assets=[],
            format=format,
        )
        return {
            "target": "collection",
            "scope": "collection",
            "summary_id": str(row.get("id") or ""),
            "version": int(row.get("version") or 0),
            "title": packaged.get("title") or title,
            "path": packaged.get("path") or "",
            "markdown_path": packaged.get("markdown_path") or "",
            "format": packaged.get("format") or format,
            "items": len(entries),
            "frames": 0,
            "frames_count": 0,
            "degraded": False,
            "assets": 0,
            "bytes": int(packaged.get("bytes") or 0),
            "notes": [],
            "note_code": "",
        }

    # ------------------------------------------------------- 合集总览（P2-08）
    #
    # 合集在库里没有"实体"：P1 只往 ``wb_project.collection_title`` 写了名字。
    # 所以这一层的做法是**按名字聚合，出总览时才建一行 ``wb_collection`` 当锚**——
    # 每集的 id 会变、集数会增加，只有名字是稳的。
    #
    # 三条边界，都是"宁可拦住也不给出半成品"：
    # 1. 少于两集不给总览（一集的东西就去看单集总结）；
    # 2. 有任何一集还没总结就不给（总览的输入就是子项总结，缺一块等于让模型编）；
    # 3. 总览**不覆盖子项**（写在 ``scope='collection'`` 的行里），失败也不碰子项。

    def _collection_children(self, title: str) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for project in self.repo.project_list_by_collection(title):
            latest = self.repo.summary_latest(str(project.get("id") or ""))
            out.append({"project": project, "summary": latest or {}})
        return out

    @staticmethod
    def _collection_root(children: list[dict[str, Any]]) -> str:
        """合集目录 = 所有子项根目录的公共父目录。

        取公共父目录而不是"第一集的上一级"：万一有子项的目录被用户挪过
        （``root_dir`` 是可以改的），拿第一集的会算到别的地方去。
        """
        import os

        dirs = [str((entry.get("project") or {}).get("root_dir") or "") for entry in children]
        dirs = [item for item in dirs if item]
        if not dirs:
            return ""
        try:
            common = os.path.commonpath(dirs)
        except ValueError:
            return os.path.dirname(dirs[0])
        # commonpath 在"只有一个目录"时会返回它自己，这时候要退到上一级
        if len(dirs) == 1 or common in dirs:
            return os.path.dirname(common)
        return common

    def collection_list(self) -> dict[str, Any]:
        """界面要的两个东西：有哪些合集、每个合集里各集准备好了没。"""
        rows = self.repo.collection_titles()
        items: list[dict[str, Any]] = []
        for row in rows:
            title = str(row.get("title") or "")
            if not title:
                continue
            collection_id = self.repo.collection_id_for(title)
            latest = self.repo.collection_summary_latest(collection_id)
            children = self._collection_children(title)
            items.append(
                {
                    "title": title,
                    "collection_id": collection_id,
                    "items": len(children),
                    "summarized": sum(1 for entry in children if entry.get("summary")),
                    "ready": len(children) >= overview_core.MIN_ITEMS
                    and all(entry.get("summary") for entry in children),
                    "has_overview": bool(latest),
                    "version": int((latest or {}).get("version") or 0),
                    "updated_at": (latest or {}).get("created_at") or "",
                    "children": [
                        {
                            "id": str((entry.get("project") or {}).get("id") or ""),
                            "title": str((entry.get("project") or {}).get("title") or ""),
                            "stage": str((entry.get("project") or {}).get("stage") or ""),
                            "bvid": str((entry.get("project") or {}).get("bvid") or ""),
                            "has_summary": bool(entry.get("summary")),
                            "one_line": str(
                                ((entry.get("summary") or {}).get("content") or {}).get("one_line")
                                or ""
                            ),
                        }
                        for entry in children
                    ],
                }
            )
        return {"collections": items}

    def summary_collection_overview(
        self, collection: str = "", role: str = "", extra: str = "", model: str = ""
    ) -> dict[str, Any]:
        title = (collection or "").strip()
        if not title:
            raise WBError("VALIDATION", "缺少合集名", msg_code="err.COLLECTION_NAME_REQUIRED")
        children = self._collection_children(title)
        if len(children) < overview_core.MIN_ITEMS:
            raise WBError(
                "CONFLICT",
                f"合集至少要有 {overview_core.MIN_ITEMS} 集才能出总览",
                f"「{title}」现在只有 {len(children)} 集",
                msg_code="err.COLLECTION_MIN_ITEMS",
                msg_params={"min": overview_core.MIN_ITEMS, "count": len(children)},
            )
        missing = [
            str((entry.get("project") or {}).get("title") or "")
            for entry in children
            if not entry.get("summary")
        ]
        if missing:
            raise WBError(
                "CONFLICT",
                f"有 {len(missing)} 集还没有总结，先给它们各出一版",
                "缺总结的：" + "、".join(missing[:5]),
                msg_code="err.COLLECTION_MISSING_SUMMARIES",
                msg_params={"count": len(missing)},
            )
        provider_id, model_name = self._pick_model(model, "collection_overview")
        client = self._llm_client_for(provider_id, task="collection_overview", model=model_name)
        if not client.configured:
            raise WBError(
                "LLM_NOT_CONFIGURED", "还没有配置大模型", msg_code="err.LLM_NOT_CONFIGURED"
            )
        picked, role_notice = summarizer.resolve_role(role, self.cfg.llm.role)
        # ``wb_job.project_id`` 有外键指向 ``wb_project``。合集的 ``col_xxx`` 不是项目，
        # 当 project_id 传进去会直接 FOREIGN KEY constraint failed —— 任务表就挂在这一步。
        # 合集信息全在 payload 里，任务行不挂项目（也就不会被"删项目"顺带删掉）。
        job = self.jobs.submit(
            "summary.collection",
            None,
            {
                "collection": title,
                "role": picked,
                "role_notice": role_notice,
                "extra": (extra or "").strip()[:400],
                "model": client.model,
                "provider": provider_id,
            },
        )
        return {
            "job": job,
            "collection": title,
            "items": len(children),
            "model": client.model,
            "provider": provider_id,
            "role": picked,
        }

    def summary_collection_get(self, id: str = "") -> dict[str, Any]:
        """``id`` 可以是合集名，也可以是 ``col_xxx``。界面两种都有。"""
        key = (id or "").strip()
        if not key:
            raise WBError("VALIDATION", "缺少合集名", msg_code="err.COLLECTION_NAME_REQUIRED")
        row = self.repo.collection_get(key)
        title = str((row or {}).get("title") or key)
        collection_id = str((row or {}).get("id") or self.repo.collection_id_for(title))
        latest = self.repo.collection_summary_latest(collection_id)
        versions = self.repo.collection_summary_list(collection_id, limit=50)
        children = self._collection_children(title)
        return {
            "found": bool(latest),
            "collection": {
                "id": collection_id,
                "title": title,
                "root_dir": str((row or {}).get("root_dir") or ""),
            },
            "overview": latest or {},
            "versions": _version_rows(versions),
            "children": [
                {
                    "id": str((entry.get("project") or {}).get("id") or ""),
                    "title": str((entry.get("project") or {}).get("title") or ""),
                    "has_summary": bool(entry.get("summary")),
                }
                for entry in children
            ],
        }

    def _collection_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        title = str(payload.get("collection") or "").strip()
        children = self._collection_children(title)
        if len(children) < overview_core.MIN_ITEMS:
            raise WBError(
                "CONFLICT",
                f"合集至少要有 {overview_core.MIN_ITEMS} 集",
                msg_code="err.COLLECTION_MIN_ITEMS",
                msg_params={"min": overview_core.MIN_ITEMS},
            )
        client = self._llm_client_for(
            str(payload.get("provider") or ""),
            task="collection_overview",
            model=str(payload.get("model") or ""),
        )
        if not client.configured:
            raise WBError(
                "LLM_NOT_CONFIGURED", "还没有配置大模型", msg_code="err.LLM_NOT_CONFIGURED"
            )
        # job 重放读到的 role 是**已落库**的历史值，不是这次的选择 → 按合同算 fallback：
        # 退役就回落默认角色，并把原因写进任务日志（入口算出的说明随 payload 带过来）。
        role, notice = summarizer.resolve_role(
            "", str(payload.get("role") or "") or self.cfg.llm.role
        )
        notice = str(payload.get("role_notice") or "") or notice
        if notice:
            ctx.log(notice)
        ctx.log(f"用 {client.model} 出合集总览：{title}（{len(children)} 集）")
        result = overview_core.run(
            title,
            children,
            client=client,
            ctx=ctx,
            role=role,
            model=client.model,
            extra=str(payload.get("extra") or ""),
            # task-59：合集总览也要把配置交给 SummaryLLM，否则坏 JSON 的补救预算与
            # llm.max_tokens 无关（见 core/overview.py 的 run() docstring 与
            # tests/wb/test_summary_llm_cfg_wiring.py 那条锁）。
            cfg=self.cfg,
        )
        ctx.check_cancel()
        content = dict(result["content"])
        root = self._collection_root(children)
        record = self.repo.collection_upsert(
            title=title,
            kind="collection",
            up_name=str((children[0].get("project") or {}).get("up_name") or ""),
            up_mid=(children[0].get("project") or {}).get("up_mid"),
            root_dir=root,
        )
        collection_id = str(record.get("id") or self.repo.collection_id_for(title))
        saved = self.repo.collection_summary_insert(
            collection_id,
            content=content,
            content_md=overview_core.to_markdown(content),
            role=str(result.get("role") or role),
            model=str(result.get("model") or client.model),
            usage=result.get("usage") or {},
            status="ready",
        )
        paths = self._write_collection_files(root, record, saved)
        self.events.emit_now("library.changed", {"reason": "collection", "collection": title})
        return {
            "summary_id": saved.get("id"),
            "collection": title,
            "version": saved.get("version"),
            "items": len(children),
            "conclusions": len(content.get("conclusions") or []),
            "watch_order": len(content.get("watch_order") or []),
            "notes": result.get("notes") or [],
            "files": paths,
            "chars": saved.get("chars"),
        }

    def _write_collection_files(
        self, root: str, record: dict[str, Any], row: dict[str, Any]
    ) -> list[str]:
        """把总览写成 ``collection_overview.md`` / ``.json``（放在合集目录根上）。

        为什么不像单集那样 ``asset_upsert``：资产表挂在 ``project_id`` 上，合集不是
        项目。硬塞进某一集名下，用户删那一集就把总览带走了。
        """
        base = Path(root or str(record.get("root_dir") or ""))
        if not str(base):
            return []
        payload = dict(row.get("content") or {})
        payload.setdefault("version", row.get("version"))
        payload.setdefault("collection", record.get("title"))
        md_path = base / "collection_overview.md"
        json_path = base / "collection_overview.json"
        history = base / "collection_overview.v{}.json".format(int(row.get("version") or 1))
        try:
            base.mkdir(parents=True, exist_ok=True)
            md_path.write_text(str(row.get("content_md") or ""), encoding="utf-8")
            body = json.dumps(payload, ensure_ascii=False, indent=2)
            json_path.write_text(body, encoding="utf-8")
            history.write_text(body, encoding="utf-8")
        except OSError as exc:
            raise WBError("IO", "合集总览写入失败", str(exc)) from exc
        return [str(md_path), str(json_path)]

    # --------------------------------------------------------- 发布草稿（P2-09）
    #
    # 这里**一个网络请求都没有**。方案书原则 7：AI 产出一律是草稿，
    # 发布入口在 Phase 5 —— 到那时才有"发出去撤不回"的代价需要门禁来兜。
    # 现在能保证的是：草稿的正文形态与字数限制和真实接口一致，
    # 用户在这里看到「80/400 字」是本机上限；平台侧可能更紧（见 12025 文案）。

    def _publish_content(self, project_id: str, summary_id: str = "") -> dict[str, Any]:
        """取一版总结的 content。没有总结就没得写草稿，直接说清楚。"""
        record = (
            self.repo.summary_get(summary_id)
            if summary_id
            else self.repo.summary_latest(project_id)
        )
        if not record:
            raise WBError(
                "CONFLICT",
                "这个项目还没有总结，先去「总结」页出一版",
                msg_code="err.PUBLISH_SUMMARY_REQUIRED",
            )
        if record.get("project_id") != project_id:
            raise WBError("VALIDATION", "这版总结不属于当前项目")
        return record

    def _with_publish_video(self, project: dict[str, Any]) -> dict[str, Any]:
        """把“发布用的视频号”叠加到项目副本上。

        本地导入项目的 bvid/aid 是空的；publish_bvid/publish_aid 是用户在发布卡
        手填的绑定。所有发布链路只看这个副本，不去改 wb_project.bvid/aid
        （那两列是下载去重身份，project_find_by_bvid 靠它们认“同一集”）。
        """
        if not project:
            return {}
        out = dict(project)
        out["bvid"] = str(project.get("publish_bvid") or project.get("bvid") or "")
        raw_aid = project.get("publish_aid") or project.get("aid")
        try:
            out["aid"] = int(raw_aid) if raw_aid else None
        except (TypeError, ValueError):
            out["aid"] = None
        return out

    def _publish_project(self, project_id: str) -> dict[str, Any]:
        project = self.repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "项目不存在", msg_code="err.PROJECT_NOT_FOUND")
        return self._with_publish_video(project)

    def _publish_video_view(self, project: dict[str, Any]) -> dict[str, Any]:
        project = project or {}
        try:
            aid = int(project.get("aid") or 0)
        except (TypeError, ValueError):
            aid = 0
        return {
            "bvid": str(project.get("bvid") or ""),
            "aid": aid,
            "platform": str(project.get("platform") or "bilibili"),
            "external_id": str(project.get("external_id") or ""),
            "source_kind": str(project.get("source_kind") or ""),
            "bound": bool(project.get("publish_bvid") or project.get("publish_aid")),
        }

    @staticmethod
    def _identify_publish_video_token(raw: str) -> tuple[str, str]:
        """前置识别发布绑定输入并拦截番剧与非法格式（零网络请求）。"""
        text = str(raw or "").strip()
        if not text:
            raise WBError("VALIDATION", "请先输入 BV 号、av 号或 B站视频链接")
        if text.isdigit():
            av_num = int(text)
            if av_num <= 0:
                raise WBError("VALIDATION", "AV 号必须大于 0")
            return "av", str(av_num)
        if resolver_mod._SHORT_IN_TEXT.search(text) and not resolver_mod._URL_ID.search(text):
            return "short", text
        try:
            kind, value, _ = resolver_mod.identify(text)
        except WBError as exc:
            raise WBError(
                "VALIDATION",
                "请输入普通视频的 BV 号、av 号或 B站视频链接",
                detail=text[:200],
            ) from exc
        if kind in ("ep", "ss", "md"):
            raise WBError(
                "VALIDATION",
                "番剧或影视链接不支持绑定发布笔记，请输入普通视频的 BV 号、av 号或视频链接",
                detail=text[:200],
            )
        if kind == "av":
            av_num = int(value)
            if av_num <= 0:
                raise WBError("VALIDATION", "AV 号必须大于 0")
            return "av", str(av_num)
        if kind == "bv":
            return "bv", value
        raise WBError(
            "VALIDATION",
            "请输入普通视频的 BV 号、av 号或 B站视频链接",
            detail=text[:200],
        )

    @staticmethod
    def _select_resolved_video_item(resolution: Any, wanted_kind: str, wanted_value: str) -> Any:
        """从 Resolution.items 中匹配目标稿件（兼容合集与单测 FakeItem）。"""
        items = list(getattr(resolution, "items", []) or [])
        if not items:
            return None
        if wanted_kind == "bv" and wanted_value:
            hit = next(
                (
                    item
                    for item in items
                    if str(getattr(item, "bvid", "") or "").lower() == wanted_value.lower()
                ),
                None,
            )
            if hit is not None:
                return hit
        elif wanted_kind == "av" and wanted_value:
            hit = next(
                (
                    item
                    for item in items
                    if str(getattr(item, "aid", "") or "") == str(wanted_value)
                ),
                None,
            )
            if hit is not None:
                return hit
        return items[0]

    def publish_resolve_video(self, video: str = "") -> dict[str, Any]:
        """只读核验发布绑定的视频号：支持 BV/av/纯数字/视频链接/短链/分享口令，不写库。"""
        kind, value = self._identify_publish_video_token(video)
        raw_text = str(video or "").strip()
        if kind == "bv":
            query = value
        elif kind == "av":
            query = f"av{value}"
        else:
            query = raw_text
        try:
            resolution = self._resolver.resolve(query)
        except WBError as exc:
            raise WBError(
                "BILI_ERROR", f"核对视频号失败：{exc.message}", detail=exc.detail
            ) from exc
        if getattr(resolution, "kind", "") == resolver_mod.KIND_BANGUMI:
            raise WBError(
                "VALIDATION",
                "番剧或影视链接不支持绑定发布笔记，请输入普通视频的 BV 号、av 号或视频链接",
                detail=raw_text[:200],
            )
        item = self._select_resolved_video_item(resolution, kind, value)
        resolved_bvid = str(getattr(item, "bvid", "") or (value if kind == "bv" else ""))
        raw_aid = getattr(item, "aid", None) or (int(value) if kind == "av" else 0)
        try:
            resolved_aid = int(raw_aid) if raw_aid else 0
        except (TypeError, ValueError):
            resolved_aid = 0
        title = str(getattr(item, "title", "") or getattr(resolution, "title", "") or "")
        up_name = str(getattr(resolution, "up_name", "") or "")
        if not resolved_bvid:
            raise WBError("BILI_ERROR", "没查到这条视频的 BV 号，检查输入是否正确")
        return {
            "raw": raw_text,
            "bvid": resolved_bvid,
            "aid": resolved_aid,
            "title": title,
            "up_name": up_name,
        }

    def _bind_publish_video(
        self,
        project: dict[str, Any],
        *,
        video: str = "",
        bvid: str = "",
        aid: str = "",
    ) -> dict[str, Any]:
        """保存用户手填的 BV/AV 号或视频链接。只写 publish_bvid/publish_aid。"""
        raw_video = str(video or "").strip()
        raw_bv = str(bvid or "").strip()
        raw_av = str(aid or "").strip()
        if not raw_video and not raw_bv and not raw_av:
            return project

        bv = ""
        av: int | None = None
        if raw_video:
            kind, value = self._identify_publish_video_token(raw_video)
            if kind in ("av", "short"):
                info = self.publish_resolve_video(raw_video)
                bv = str(info.get("bvid") or "")
                resolved_aid = info.get("aid")
                av = int(resolved_aid) if resolved_aid else None
            else:
                bv = value
                try:
                    info = self.publish_resolve_video(bv)
                except WBError:
                    av = None
                else:
                    resolved_aid = info.get("aid")
                    av = int(resolved_aid) if resolved_aid else None
                    if info.get("bvid"):
                        bv = str(info["bvid"])
        else:
            if raw_bv:
                try:
                    kind, value = self._identify_publish_video_token(raw_bv)
                except WBError as exc:
                    raise WBError(
                        "VALIDATION",
                        "BV 号格式不对：应形如 BV1xx411c7mD",
                        msg_code="err.PUBLISH_VIDEO_ID_INVALID",
                    ) from exc
                if kind != "bv":
                    raise WBError(
                        "VALIDATION",
                        "BV 号格式不对：应形如 BV1xx411c7mD",
                        msg_code="err.PUBLISH_VIDEO_ID_INVALID",
                    )
                bv = value
            if raw_av:
                try:
                    kind, value = self._identify_publish_video_token(raw_av)
                except WBError as exc:
                    raise WBError("VALIDATION", "AV 号格式不对：应形如 av123456") from exc
                if kind != "av":
                    raise WBError("VALIDATION", "AV 号格式不对：应形如 av123456")
                av = int(value)

            if bv and av:
                try:
                    resolution = self._resolver.resolve(bv)
                except WBError as exc:
                    raise WBError(
                        "BILI_ERROR", f"核对视频号失败：{exc.message}", detail=exc.detail
                    ) from exc
                items = list(getattr(resolution, "items", []) or [])
                found = [int(item.aid) for item in items if getattr(item, "aid", None)]
                if not found:
                    raise WBError("BILI_ERROR", "没查到这条视频的 av 号，检查 BV 号是否正确")
                if av not in found:
                    raise WBError("VALIDATION", "BV 号与 AV 号不是同一个视频")
            elif av is not None:
                try:
                    resolution = self._resolver.resolve(f"av{av}")
                except WBError as exc:
                    raise WBError(
                        "BILI_ERROR", f"核对视频号失败：{exc.message}", detail=exc.detail
                    ) from exc
                item = self._select_resolved_video_item(resolution, "av", str(av))
                bv = str(getattr(item, "bvid", "") or "") if item else ""
                if not bv:
                    raise WBError("BILI_ERROR", "没查到这条视频的 BV 号，检查 av 号是否正确")
            elif bv:
                try:
                    resolution = self._resolver.resolve(bv)
                except WBError:
                    av = None
                else:
                    item = self._select_resolved_video_item(resolution, "bv", bv)
                    raw_item_aid = getattr(item, "aid", None) if item else None
                    try:
                        av = int(raw_item_aid) if raw_item_aid else None
                    except (TypeError, ValueError):
                        av = None

        old_bv = str(project.get("publish_bvid") or "")
        old_aid = project.get("publish_aid")
        keep_aid = av
        if bv and keep_aid is None and old_bv == bv and old_aid:
            try:
                keep_aid = int(old_aid)
            except (TypeError, ValueError):
                keep_aid = None
        self.repo.project_set_publish_video(
            str(project.get("id") or ""), bvid=bv or None, aid=keep_aid
        )
        return self._publish_project(str(project.get("id") or ""))

    def publish_preview(
        self, project_id: str, summary_id: str = "", confirmed: bool = False
    ) -> dict[str, Any]:
        project = self._publish_project(project_id)
        record = self._publish_content(project_id, summary_id)
        draft = publisher_core.build_draft(
            project,
            record.get("content") or {},
            disclose=self.cfg.publish.disclose_ai,
        )
        draft["summary_id"] = record.get("id", "")
        draft["version"] = record.get("version", 1)
        note_row = self.repo.publish_for_project(project_id)
        draft["note"] = publisher_core.row_view(note_row)
        draft["video"] = self._publish_video_view(project)
        draft["gates"] = self._publish_gates(
            draft, project=project, note=note_row or {}, confirmed=confirmed
        )
        return draft

    def publish_note(
        self,
        project_id: str,
        note_pk: str = "",
        summary_id: str = "",
        title: str = "",
        summary: str = "",
        content: str = "",
        video: str = "",
        bvid: str = "",
        aid: str = "",
    ) -> dict[str, Any]:
        project = self._publish_project(project_id)
        if note_pk:
            # 草稿行是按 id 更新的。id 若属于另一个项目，这次「保存」会把那个项目的
            # 草稿标题/摘要/正文整份覆盖掉（D1：跨项目覆盖）。
            target = self.repo.publish_get(note_pk)
            if target and str(target.get("project_id") or "") != str(project_id):
                raise WBError("CONFLICT", "这份草稿属于另一个视频，不能在这里覆盖")
        record = self._publish_content(project_id, summary_id)
        if str(video).strip() or str(bvid).strip() or str(aid).strip():
            project = self._bind_publish_video(project, video=video, bvid=bvid, aid=aid)
        draft = publisher_core.build_draft(
            project,
            record.get("content") or {},
            disclose=self.cfg.publish.disclose_ai,
            title=title,
        )
        # 用户手改过正文时以他的为准：Delta 是他能看到的最终形态，
        # 拿 Markdown 覆盖回去等于把他的编辑丢掉。
        use_content = content.strip() or draft["content"]
        draft["content"] = use_content
        draft["content_text"] = publisher_core.plain_text(use_content)
        draft["chars"] = publisher_core.count_chars(draft["content_text"])
        if not draft["content_text"].strip():
            draft["warnings"].append("正文是空的")
        publisher_core.check_draft(draft)
        row = self.repo.publish_note_upsert(
            project_id,
            bvid=str(project.get("bvid") or ""),
            aid=self._publish_aid(project),
            title=draft["title"],
            summary=draft["summary"],
            content=use_content,
            note_pk=note_pk,
        )
        self.events.emit_now("publish.updated", {"project_id": project_id, "status": "draft"})
        view = publisher_core.row_view(row)
        return {
            "note": view,
            "draft": draft,
            "warnings": draft["warnings"],
            "video": self._publish_video_view(project),
            "gates": self._publish_gates(view, project=project, note=row, confirmed=True),
        }

    def publish_records(self, limit: int = 50) -> dict[str, Any]:
        """发过 / 撤过 / 发失败的记录（草稿不算，草稿在草稿列表里）。"""
        rows = self.repo.publish_records(limit=max(1, min(200, int(limit))))
        records = [publisher_core.record_view(row) for row in rows]
        counts = {"published": 0, "withdrawn": 0, "failed": 0}
        for row in records:
            key = str((row or {}).get("status") or "")
            if key in counts:
                counts[key] += 1
        return {"records": [row for row in records if row], "counts": counts, "total": len(rows)}

    def publish_list(self, project_id: str = "") -> dict[str, Any]:
        """左栏「草稿」列表：**只回草稿**。

        发过 / 撤过的行属于发布记录（`publish.records`），混进草稿列表会让人
        以为它们还能改——点开一看正文早就发出去了，改它也只改本地。
        """
        rows = [
            row
            for row in self.repo.publish_list(project_id)
            if str(row.get("status") or "draft") == "draft"
        ]
        return {
            "notes": [publisher_core.row_view(row) for row in rows],
            "limits": self._publish_limits(),
        }

    def publish_get(self, id: str = "", confirmed: bool = False) -> dict[str, Any]:
        row = self.repo.publish_get(id)
        if not row:
            raise WBError("NOT_FOUND", "草稿不存在", msg_code="err.PUBLISH_DRAFT_NOT_FOUND")
        project = self._with_publish_video(
            self.repo.project_get(str(row.get("project_id", ""))) or {}
        )
        view = publisher_core.row_view(row)
        view["project_title"] = project.get("title", "")
        view["up_name"] = project.get("up_name", "")
        return {
            "note": view,
            "limits": self._publish_limits(),
            "video": self._publish_video_view(project),
            "gates": self._publish_gates(view, project=project, note=row, confirmed=confirmed),
        }

    def publish_delete(self, id: str = "") -> dict[str, Any]:
        """只删本地草稿行。

        守卫只看一件事：**这条记录有没有真的发出去过**。发出去的笔记在 B站 上
        还挂着，删掉本地这一行只会让界面再也找不到它（撤回也撤回不了），
        所以已发布/已撤回的记录必须留着。状态是 failed 的照删 —— 那行本来就
        只说明"发失败了"，没有对应的线上对象。
        """
        row = self.repo.publish_get(id) if id else None
        if not row:
            raise WBError("NOT_FOUND", "草稿不存在", msg_code="err.PUBLISH_DRAFT_NOT_FOUND")
        status = str(row.get("status") or "draft")
        if status in ("published", "withdrawn"):
            raise WBError(
                "CONFLICT",
                "这条已经发到 B站 了，本地记录不能删；要下架请先「撤回笔记」",
            )
        removed = self.repo.publish_delete(id)
        if not removed:
            raise WBError("NOT_FOUND", "草稿不存在", msg_code="err.PUBLISH_DRAFT_NOT_FOUND")
        self.events.emit_now("publish.updated", {"project_id": "", "status": "deleted"})
        return {"removed": removed}

    def publish_publish(self, id: str, confirmed: bool = False) -> dict[str, Any]:
        """把草稿发成笔记。这是全应用唯一不可撤销的动作。

        并发保护：拿到锁才算数。非阻塞——第二个请求立刻拿到 CONFLICT，
        而不是排队等着把同一份草稿再发一遍。
        """
        if not self._publish_lock.acquire(blocking=False):
            raise WBError("CONFLICT", "上一次发布还没返回，等它结束再试")
        try:
            return self._publish_publish_locked(id, confirmed)
        finally:
            self._publish_lock.release()

    def _publish_publish_locked(self, id: str, confirmed: bool = False) -> dict[str, Any]:
        row = self.repo.publish_get(id)
        if not row:
            raise WBError("NOT_FOUND", "草稿不存在", msg_code="err.PUBLISH_DRAFT_NOT_FOUND")
        status = str(row.get("status") or "draft")
        if status == "published":
            raise WBError(
                "CONFLICT",
                f"这条已经发过了（note_id={row.get('note_id') or '未知'}）",
            )
        if not confirmed:
            raise WBError(
                "CONFLICT",
                "还没勾「我已阅读并确认」，这条不发布",
                msg_code="err.PUBLISH_ACK_REQUIRED",
            )

        project = self._with_publish_video(
            self.repo.project_get(str(row.get("project_id", ""))) or {}
        )
        view = publisher_core.row_view(row)
        gates = self._publish_gates(view, project=project, note=row, confirmed=True)
        if not gates.get("ready"):
            blocked = [g for g in gates.get("gates", []) if g.get("status") != "ok"]
            reason = "；".join(
                f"{g.get('label')}：{g.get('reason') or g.get('status')}" for g in blocked
            )
            raise WBError(
                "CONFLICT",
                f"门禁没过，先处理这几项：{reason}",
                detail=json.dumps(gates, ensure_ascii=False),
                msg_code="err.PUBLISH_GATE_BLOCKED",
            )

        # aid 缺了就地补：老草稿（2026-11-07 之前存的）这一列必然是空的，
        # 而发布必须拿 aid 当 oid。补不到才报错，且报错里说清楚"哪个项目"。
        aid = row.get("aid") or self._publish_aid(project)
        if not aid:
            raise WBError(
                "CONFLICT",
                "这个视频没有 aid（av 号），发不了笔记。"
                "项目目录里也找不到 source.wb.json，重新下载这一集会把它补上。",
            )
        if aid != row.get("aid"):
            # 顺手补回草稿行，下次发布不用再走一遍解析
            self.repo.publish_note_upsert(
                str(row.get("project_id") or ""),
                bvid=str(row.get("bvid") or ""),
                aid=aid,
                title=str(row.get("title") or ""),
                summary=str(row.get("summary") or ""),
                content=str(row.get("content") or ""),
                note_pk=str(row.get("id") or ""),
            )
            row = self.repo.publish_get(str(row.get("id") or "")) or row

        try:
            client = self._gateway.client()
        except WBError as exc:
            raise WBError(exc.code, f"登录态用不了：{exc.message}", detail=exc.detail) from exc

        try:
            out = publisher_core.post_note(
                client,
                {
                    "aid": row.get("aid"),
                    "title": row.get("title"),
                    "summary": row.get("summary"),
                    "content": row.get("content"),
                },
                auto_comment=bool(self.cfg.publish.auto_comment),
                on_retry=lambda msg: self.events.emit_now(
                    "app.toast", {"level": "info", "text": msg}
                ),
            )
        except WBError as exc:
            # 失败**保留草稿**：用户改两个字就能重发，不该让他从总结重来一遍
            self.repo.publish_set_status(id, "failed", error=exc.message)
            self.events.emit_now(
                "publish.updated", {"id": id, "status": "failed", "error": exc.message}
            )
            raise

        self.repo.publish_set_status(id, "published", note_id=out.get("note_id") or "")
        bvid = str(row.get("bvid") or "")
        self.events.emit_now("publish.updated", {"id": id, "status": "published"})
        return {
            "note": publisher_core.row_view(self.repo.publish_get(id)),
            "note_id": out.get("note_id") or "",
            "attempts": out.get("attempts", 1),
            "url": f"https://www.bilibili.com/video/{bvid}" if bvid else "",
        }

    def publish_withdraw(self, id: str) -> dict[str, Any]:
        """撤回已发布的笔记（按 note_id 删）。"""
        row = self.repo.publish_get(id)
        if not row:
            raise WBError("NOT_FOUND", "草稿不存在", msg_code="err.PUBLISH_DRAFT_NOT_FOUND")
        if str(row.get("status") or "") != "published":
            raise WBError("CONFLICT", "只有已发布的笔记才能撤回")
        if not row.get("note_id"):
            raise WBError("CONFLICT", "这条记录没有 note_id，撤不回来（可能是发布时没拿到）")

        try:
            client = self._gateway.client()
        except WBError as exc:
            raise WBError(exc.code, f"登录态用不了：{exc.message}", detail=exc.detail) from exc

        aid = row.get("aid") or self._publish_aid(
            self._with_publish_video(self.repo.project_get(str(row.get("project_id", ""))) or {})
        )
        publisher_core.withdraw_note(client, aid=aid, note_id=str(row["note_id"]))
        self.repo.publish_set_status(id, "withdrawn")
        self.events.emit_now("publish.updated", {"id": id, "status": "withdrawn"})
        return {
            "note": publisher_core.row_view(self.repo.publish_get(id)),
            "note_id": str(row.get("note_id")),
        }

    def publish_regenerate(self, id: str, part: str = "all") -> dict[str, Any]:
        """按当前项目的最新总结重算标题与正文（**不落库**）。

        摘要字段已下线（2026-11-07），所以这里只剩两种用法：

        - `part="title"`：用户对正文满意、只想换标题 —— 标题取最新的，
          正文沿用库里那一份（他可能已经手改过）。
        - `part="all"`（或其它值）：标题与正文都按最新总结重写。
        """
        row = self.repo.publish_get(id)
        if not row:
            raise WBError("NOT_FOUND", "草稿不存在", msg_code="err.PUBLISH_DRAFT_NOT_FOUND")
        project = self._with_publish_video(
            self.repo.project_get(str(row.get("project_id", ""))) or {}
        )
        record = self.repo.summary_latest(str(row.get("project_id", "")))
        if not record:
            raise WBError(
                "CONFLICT",
                "这个项目还没有总结，重新生成也没有素材",
                msg_code="err.PUBLISH_SUMMARY_REQUIRED",
            )
        fresh = publisher_core.build_draft(
            project,
            record.get("content") or {},
            disclose=self.cfg.publish.disclose_ai,
        )
        # 库里那份可能还带着老版本写进去的注意事项（2026-11-07 之前落的行）。
        # 读出来先洗一遍：否则「只换标题」会把那段又塞回预览，用户看着不对再点保存，
        # 就等于把已经下线的字段偷偷复活了一次。
        keep_content = publisher_core.strip_caution_lines(str(row.get("content", "") or ""))
        draft = fresh
        if part == "title" and keep_content.strip():
            # 只换标题（拿最新总结的），正文保留用户已经编辑过的版本
            draft = dict(fresh)
            draft["title"] = fresh["title"]
            text = publisher_core.plain_text(keep_content)
            draft["content"] = keep_content
            draft["content_text"] = text
            draft["chars"] = publisher_core.count_chars(text)
            draft["title_chars"] = len(str(draft["title"] or ""))
        draft["note"] = publisher_core.row_view(row)
        draft["summary_id"] = record.get("id", "")
        draft["version"] = record.get("version", 1)
        draft["video"] = self._publish_video_view(project)
        return {
            "draft": draft,
            "part": part,
            "gates": self._publish_gates(draft, project=project, note=row),
        }

    def _publish_gates(
        self,
        draft: dict[str, Any],
        *,
        project: dict[str, Any] | None = None,
        note: dict[str, Any] | None = None,
        confirmed: bool = False,
        logged_in: bool | None = None,
    ) -> dict[str, Any]:
        """算三道门禁的当前状态。

        只做本地能判断的部分：登录态读本地凭证（不发请求），"视频还能不能访问"
        要发布那一刻才知道，所以它给 ``todo``，界面上照实写"发布时再确认"。
        """
        project = project or {}
        bvid = str(project.get("bvid", "") or (note or {}).get("bvid", "") or "")
        published = self.repo.publish_published(bvid) if bvid else []
        published_note = next(
            (row for row in published if str(row.get("id", "")) != str((note or {}).get("id", ""))),
            None,
        )
        # 限流按**账号**算，不按视频算：B站 的 60 秒间隔是防连发，
        # 只盯同一个 bvid 的话，换个视频就能绕过去——那个限制等于没做。
        # 重复检查仍然只看同一个 bvid（上面那份 published）。
        last_publish_at = ""
        for row in self.repo.publish_published():
            stamp = str(row.get("published_at", "") or "")
            if stamp > last_publish_at:
                last_publish_at = stamp
        if logged_in is None:
            logged_in = self._gateway.is_logged_in()
        return publisher_core.gate_report(
            draft,
            project=project,
            note=note or {},
            published_note=published_note,
            last_publish_at=last_publish_at,
            min_interval_seconds=self.cfg.publish.min_interval_seconds,
            confirmed=confirmed,
            logged_in=logged_in,
        )

    def _publish_limits(self) -> dict[str, int]:
        # 摘要字段已下线（2026-11-07）：界面上不再有摘要输入框，这里也不再回上限。
        return {"title": publisher_core.TITLE_MAX}

    def _publish_aid(self, project: dict[str, Any]) -> int | None:
        """这个项目的 aid（av 号）。三条腿按代价从低到高走。

        为什么必须在这里兜底：`wb_project.aid` 历史上**从来没被写过**——
        下载 worker 组装项目字段时把解析器给的 aid 丢了（sidecar 里其实有）。
        于是发布一律死在「这条草稿没有 aid，定位不到视频」，
        而门禁只看 bvid，界面上三道门全绿，用户点下去只得到一句看不懂的报错。

        1. 项目行里的 aid（新下载的项目会有）；
        2. 项目目录下的 `source.wb.json`（老项目都有，里面写着 aid）；
        3. 拿 bvid 现问一次解析器（最贵，只在上面两条都空时才走）。
        """
        project = project or {}
        aid = project.get("aid")
        if aid:
            return int(aid)
        root = str(project.get("root_dir") or "").strip()
        if root:
            try:
                from video_workbench.core.layout import SIDECAR, read_sidecar

                side = read_sidecar(Path(root) / SIDECAR)
            except Exception:  # noqa: BLE001 - 读不到 sidecar 只说明这条路不通
                side = {}
            if side.get("aid"):
                try:
                    return int(side["aid"])
                except (TypeError, ValueError):
                    pass
        bvid = str(project.get("bvid") or "").strip()
        if not bvid:
            return None
        try:
            resolution = self._resolver.resolve(bvid)
            items = list(getattr(resolution, "items", []) or [])
            found = getattr(items[0], "aid", None) if items else None
        except Exception:  # noqa: BLE001 - 解析失败就把 None 交回，让上层报原话
            return None
        try:
            return int(found) if found else None
        except (TypeError, ValueError):
            return None

    # ------------------------------------------------------- 切片候选（P3-01/02/03）

    def _clip_client(self) -> tuple[Any, str]:
        """给候选生成用的模型客户端。

        没配模型**不报错**：这一层有规则兜底（按弹幕峰值切窗口），用户至少能看到
        "这几个位置还行"。返回一个"一叫就失败"的桩，让 `clipper.generate` 走兜底，
        而不是把整个功能锁在配置页后面。
        """
        try:
            client = self._llm_client("clip_analyze")
            client.require()  # 不 require 的话，没配 key 会在第一批请求里才炸 401
            return client, str(self.cfg.llm.model or "")
        except WBError as exc:
            if exc.code != "LLM_NOT_CONFIGURED":
                raise
            return _UnconfiguredClient(), ""

    def _vision_client(self) -> tuple[Any, str]:
        """返回显式配置的 `llm.tasks.vision` 客户端；未单独配置时返回 `(None, "")`。

        需要「留空回落默认模型」的显式精析由 `_explicit_vision_client` 负责；
        这里保持只看 `tasks.vision`，供隐式附带精析与主体跟随增强复用。
        """
        model = str(getattr(self.cfg.llm.tasks, "vision", "") or "").strip()
        if not model:
            return None, ""
        try:
            client = self._llm_client("vision")
            client.require()
            return client, str(getattr(client, "model", "") or model)
        except WBError as exc:
            if exc.code != "LLM_NOT_CONFIGURED":
                raise
            return None, ""

    def _explicit_vision_client(self) -> tuple[Any, str, str]:
        """显式视觉精析的客户端路由：优先 `tasks.vision`，留空则跟随当前默认通用模型。

        返回 `(client, model_name, vision_source)`，`vision_source` 为 `"task"` 或 `"default"`。
        """
        configured = str(getattr(self.cfg.llm.tasks, "vision", "") or "").strip()
        if configured:
            client, model = self._vision_client()
            if client is None:
                raise WBError(
                    "LLM_NOT_CONFIGURED",
                    "已配置的图像理解模型尚未填齐地址、密钥或模型名，请在「设置 → 模型 → "
                    "按任务指定模型 → 图像理解（视觉精析）」中检查配置",
                    msg_code="err.VISION_TASK_MODEL_NOT_CONFIGURED",
                )
            return client, model, "task"
        try:
            client = self._llm_client("vision")
            client.require()
        except WBError as exc:
            if exc.code != "LLM_NOT_CONFIGURED":
                raise
            raise WBError(
                "LLM_NOT_CONFIGURED",
                "默认模型尚未配置完整，无法执行视觉精析；请在「设置 → 模型」中配置默认模型，"
                "或为「图像理解（视觉精析）」指定多模态模型",
                msg_code="err.VISION_DEFAULT_MODEL_NOT_CONFIGURED",
            ) from exc
        resolved = (
            str(getattr(client, "model", "") or "").strip()
            or resolve_task_model(self.cfg.llm, "vision")[1]
        )
        return client, resolved, "default"

    def clip_analyze(
        self,
        project_id: str = "",
        kinds: list[str] | None = None,
        count: int | None = None,
        refine: bool | None = None,
        require_summary: bool = False,
        mode: str = "",
        stage: str = "full",
        compact: bool = False,
        compact_level: str = "",
        chapter_granularity: str = "",
    ) -> dict[str, Any]:
        project = self.repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "找不到这个项目")
        if not self.repo.transcript_get(project_id):
            raise WBError("CONFLICT", "这个项目还没有字幕，先转录再挑切片")
        if str(mode or "") not in ("", "auto", "single", "chunked"):
            raise WBError("VALIDATION", "mode 只能是 auto / single / chunked")
        if str(stage or "") not in ("chapters", "full"):
            raise WBError("VALIDATION", "stage 只能是 chapters / full")
        if str(compact_level or "") not in ("", "light", "standard", "aggressive"):
            raise WBError("VALIDATION", "compact_level 只能是 light / standard / aggressive")
        if str(chapter_granularity or "") not in ("", *clip_longform.CHAPTER_GRANULARITY):
            raise WBError(
                "VALIDATION",
                "chapter_granularity 只能是 compact / long / natural",
            )
        if compact and str(stage or "full") != "full":
            # 只分章阶段不做去水；显式组合也不该静默吞掉，给前端明确报错。
            raise WBError("VALIDATION", "compact 只在 stage=full 时可用")
        wanted = [kind for kind in (kinds or list(clipper.RANGES)) if kind in clipper.RANGES]
        # count 为空/未显式指定/历史传 0 时采用配置 candidate_count；正数显式传参仍然覆盖它。
        if count is not None and int(count) > 0:
            resolved_count = int(count)
        else:
            resolved_count = int(self.cfg.clip.candidate_count)
        job = self.jobs.submit(
            "clip.analyze",
            project_id,
            {
                "project_id": project_id,
                "kinds": wanted or list(clipper.RANGES),
                "count": max(1, min(100, resolved_count)),
                # False 表示"这次不要精析"；None 表示"按配置来"
                "refine": refine,
                "require_summary": bool(require_summary),
                "mode": str(mode or ""),
                "stage": str(stage or "full"),
                "compact": bool(compact),
                "compact_level": str(compact_level or ""),
                "chapter_granularity": str(chapter_granularity or ""),
            },
        )
        return {"job": job}

    def _clip_heat_buckets(
        self, ctx: JobContext, project: dict[str, Any]
    ) -> tuple[dict[int, int], list[str]]:
        """加载 5 秒弹幕热度桶；缓存缺失且项目是 B 站时按需拉一次在线弹幕补缓存。

        返回 (buckets, notes)。任何拉取异常都只记日志、绝不阻断选片——热度是加分项，
        不是前置条件；失败原因除了进日志，也通过 notes 并入任务结果，供界面展示。
        """
        notes: list[str] = []
        root = str(project.get("root_dir") or "")
        buckets, _total = danmaku_core.load_heat_buckets(root)
        if buckets:
            return buckets, notes
        try:
            cid = int(project.get("cid") or 0)
        except (TypeError, ValueError):
            cid = 0
        if not cid or not bool(getattr(self.cfg.collect.danmaku, "enabled", False)):
            return buckets, notes
        try:
            client = self._gateway.client()
            raw = client.get_bytes(danmaku_core.DANMAKU_XML_URL, {"oid": cid})
            parsed = danmaku_core.parse_bytes(raw)
            if not parsed:
                return buckets, notes
            payload = self._danmaku_payload(parsed, project)
            self._store_danmaku_cache(ctx, root, payload)
            buckets, _total = danmaku_core.load_heat_buckets(root)
        except Exception as exc:  # noqa: BLE001 - 弹幕只是加分项，抓不到就继续
            msg = f"弹幕热度拉取失败，已仅用字幕继续：{exc}"
            ctx.log(msg)
            notes.append(msg)
        return buckets, notes

    def _analyze_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        project_id = str(payload.get("project_id") or "")
        project = self.repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "找不到这个项目")
        transcript = self.repo.transcript_get(project_id)
        segments = list((transcript or {}).get("segments") or [])
        if not segments:
            raise WBError("CONFLICT", "这个项目还没有字幕，先转录再挑切片")
        latest_summary = self.repo.summary_latest(project_id)
        if payload.get("require_summary") and not latest_summary:
            raise WBError("CONFLICT", "这个项目还没有内容总结，先完成内容总结再生成切片候选")
        summary_context = clipper.format_summary_context((latest_summary or {}).get("content"))
        if summary_context:
            ctx.log("已加载最新内容总结大纲作为切片挑选依据")
        duration_ms = self._clip_duration(project_id)
        # 把 ClipConfig 的时长/吸附配置真正接进生成链路（此前是空转的默认值）。
        # 单一 owner 是 _ranges_limits：segment_max_seconds=0 的「不限」语义只在那里解释一次。
        ranges_limits = self._ranges_limits()
        tolerance_ms = int(self.cfg.clip.snap_tolerance_ms)
        # 弹幕热度真源：优先用 danmaku.json 的 5 秒桶；老缓存/缺缓存时按需补一次。
        heat_map, heat_notes = self._clip_heat_buckets(ctx, project)
        if heat_map:
            ctx.log(f"载入弹幕热度桶 {len(heat_map)} 个（用于候选热度加成）")
        actual_mode = clip_longform.resolve_analyze_mode(
            segments,
            duration_ms,
            requested_mode=str(payload.get("mode") or ""),
            config_mode=str(self.cfg.clip.analyze_mode),
        )
        stage = str(payload.get("stage") or "full")
        if actual_mode == "chunked":
            client, model = self._clip_client()
            return self._analyze_chunked_job(
                ctx,
                project_id,
                segments,
                duration_ms,
                summary_context,
                heat_map,
                heat_notes,
                ranges_limits,
                tolerance_ms,
                stage,
                client,
                model,
                refine=payload.get("refine"),
                compact=bool(payload.get("compact")),
                compact_level=str(payload.get("compact_level") or ""),
                chapter_granularity=str(payload.get("chapter_granularity") or ""),
            )
        wanted_kinds = (
            ["segment"]
            if stage == "chapters"
            else list(payload.get("kinds") or list(clipper.RANGES))
        )
        if stage == "chapters":
            ctx.log("本次只做分章，只要 segment 章节")
        extra: list[str] = []
        if len([seg for seg in segments if str(seg.get("text", "")).strip()]) > (
            clip_longform.LONGFORM_SEGMENT_COUNT
        ):
            over_note = "字幕超过 600 句，建议切换长片分块模式（mode=chunked）"
            ctx.log(over_note)
            extra.append(over_note)
        client, model = self._clip_client()
        ctx.log("开始挑候选")
        single_window = _ProgressWindow(ctx, 0.0, 0.6)
        single_window.report(0.0, "挑候选")
        out = clipper.generate(
            segments,
            client=client,
            duration_ms=duration_ms,
            kinds=wanted_kinds,
            count=int(payload.get("count") or 12),
            model=model,
            summary_context=summary_context,
            on_progress=ctx.log,
            tolerance_ms=tolerance_ms,
            ranges_limits=ranges_limits,
            precomputed_heat=heat_map,
        )
        if ctx.should_cancel():
            ctx.check_cancel()
        single_window.report(1.0, "挑候选")

        # 旧的 AI 候选让位，locked / 手动 / topic_compile 专题片保留（P3-04）。
        # 先落库再按候选 id 做视觉精析：与 chunked 走同一个 _refine_rows_with_vision，
        # 决策 #8 的边界（只精析 highlight 与 <=180s 的短 segment）由它统一执行，
        # 避免 single/chunked 两套行为漂移。
        cleared = self.repo.candidate_clear(project_id, exclude_origins=["topic_compile"])
        rows = clipper.to_rows(out["candidates"], source="ai", origin=str(out["source"]))
        created = [self.repo.candidate_insert(project_id, **row) for row in rows]
        v_notes, refined, vision_model, audio_used = self._refine_rows_with_vision(
            ctx,
            project_id,
            created,
            segments,
            flag=payload.get("refine"),
            window=_ProgressWindow(ctx, 0.6, 1.0),
        )
        # 热度拉取失败说明排在最前，避免被候选阶段的大量吸附说明挤出 [:12] 截断。
        notes = heat_notes + extra + v_notes + list(out["notes"])
        ctx.log(f"清掉旧候选 {cleared} 条，写入 {len(created)} 条")
        reason = "chapters" if stage == "chapters" else "analyze"
        self.events.emit_now("clip.updated", {"project_id": project_id, "reason": reason})
        return {
            "project_id": project_id,
            "mode": actual_mode,
            "stage": stage,
            "added": len(created),
            "cleared": cleared,
            "source": out["source"],
            "dropped": len(out["dropped"]),
            "notes": notes[:12],
            "model": out.get("model") or model,
            "refined": refined,
            "vision_model": vision_model,
            "audio_analyzed": audio_used,
        }

    # ------------------------------------------------------ 长片分块分章 / 章内高光

    @staticmethod
    def _chapter_rows(candidates: list[dict[str, Any]]) -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = []
        for item in candidates or []:
            start = int(item.get("start_ms") or 0)
            end = int(item.get("end_ms") or start)
            rows.append(
                {
                    "kind": "segment",
                    "start_ms": start,
                    "end_ms": end,
                    "score": int(item.get("score") or 0),
                    "title": str(item.get("title") or "").strip()[:80],
                    "reason": str(item.get("reason") or "").strip()[:300],
                    "quote": str(item.get("quote") or "").strip(),
                    "tags": list(item.get("tags") or []),
                    "source": "ai",
                    "notes": dict(item.get("notes") or {}),
                    "ranges": item.get("ranges") or [{"start_ms": start, "end_ms": end}],
                }
            )
        return rows

    @staticmethod
    def _highlight_row(parent_id: str, item: dict[str, Any]) -> dict[str, Any]:
        start = int(item.get("start_ms") or 0)
        end = int(item.get("end_ms") or start)
        return {
            "kind": "highlight",
            "start_ms": start,
            "end_ms": end,
            "score": int(item.get("score") or 0),
            "title": str(item.get("title") or "").strip()[:80],
            "reason": str(item.get("reason") or "").strip()[:200],
            "quote": str(item.get("quote") or "").strip(),
            "tags": list(item.get("tags") or []),
            "source": "ai",
            "notes": {
                "origin": str(item.get("origin") or "llm"),
                "parent_id": parent_id,
                "thesis": str(item.get("reason") or "").strip()[:300],
            },
            "parent_id": parent_id,
            "ranges": item.get("ranges") or [{"start_ms": start, "end_ms": end}],
        }

    def _ranges_limits(self) -> dict[str, tuple[int, int]]:
        """切片时长区间。

        segment_max_seconds == 0 是合法配置，语义为「不限」，必须原样传 0 出去：
        clipper 侧（normalize / _clamp_span / rule_candidates / describe_kinds）统一按
        ``high <= 0`` 跳过截断，大章再由子小节的时间包络硬算（决策 #7）。这里**不许**
        回落到 clipper.RANGES 的 480 秒——那会把用户显式声明的「不限」偷偷改写成 8 分钟硬上限。
        """
        raw_max = int(self.cfg.clip.segment_max_seconds)
        # 0 = 不限上限，必须原样返回 0（clipper 侧 high<=0 一律跳过截断）。
        # 这里绝不能回落到 clipper.RANGES["segment"][1]（480 秒）——那等于把
        # 用户显式声明的「不限」偷偷改写成 8 分钟硬上限。
        segment_high = raw_max * 1000 if raw_max > 0 else 0
        return {
            "highlight": (
                int(self.cfg.clip.highlight_min_seconds) * 1000,
                int(self.cfg.clip.highlight_max_seconds) * 1000,
            ),
            "segment": (
                int(self.cfg.clip.segment_min_seconds) * 1000,
                segment_high,
            ),
        }

    def _refine_rows_with_vision(
        self,
        ctx: JobContext,
        project_id: str,
        rows: list[dict[str, Any]],
        segments: list[dict[str, Any]],
        *,
        flag: bool | None = None,
        manual: bool = False,
        window: "_ProgressWindow | None" = None,
    ) -> tuple[list[str], int, str, int]:
        """按决策 #8 的边界做视觉精析：只送 highlight 与 <=180s 的短 segment。

        长 segment 默认跳过（在 notes 说明）；返回 (notes, refined, vision_model, audio)。
        精析结果按候选 id 回写到库（refine_candidates 会重排，不能按位置对）。
        """
        notes: list[str] = []
        if not rows:
            return notes, 0, "", 0

        def effective(row: dict[str, Any]) -> int:
            ranges = row.get("ranges") or [
                {"start_ms": row.get("start_ms") or 0, "end_ms": row.get("end_ms") or 0}
            ]
            return clip_ranges.effective_duration_ms(ranges)

        long_rows = [
            row for row in rows if row.get("kind") != "highlight" and effective(row) > 180_000
        ]
        if long_rows and not manual:
            notes.append(
                f"{len(long_rows)} 个长章节（>180 秒）默认跳过画面精析，需要时可对单条手动精析"
            )
        want = bool(str(getattr(self.cfg.llm.tasks, "vision", "") or "").strip())
        explicit = bool(manual or flag is True)
        if flag is False:
            notes.append("按本次请求跳过了画面精析")
            return notes, 0, "", 0
        if not explicit and not want:
            # 隐式附带精析（clip_analyze 的 flag=None 且非 manual）只在显式配置
            # tasks.vision 时触发；纯文本默认模型不应在每次分析时白撞一次 400。
            notes.append("没配 vision 模型，跳过画面精析（分数只按字幕与弹幕热度算）")
            return notes, 0, "", 0
        subset = (
            [row for row in rows if row.get("id")]
            if manual
            else [
                row for row in rows if row.get("kind") == "highlight" or effective(row) <= 180_000
            ]
        )
        if not subset:
            return notes, 0, "", 0
        if want:
            client_v, vision_model = self._vision_client()
            vision_source = "task"
            if client_v is None:
                if explicit:
                    client_v, vision_model, vision_source = self._explicit_vision_client()
                else:
                    return notes, 0, "", 0
        else:
            client_v, vision_model, vision_source = self._explicit_vision_client()
        source = next(
            (a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"), {}
        )
        source_path = str(source.get("path") or "")
        project_row = self.repo.project_get(project_id) or {}
        project_root = str(project_row.get("root_dir") or "")
        if source_path and Path(source_path).is_file() and project_root:
            try:
                cached_layout = clip_refine.read_visual_layout(project_root)
                fingerprint = clip_refine._source_fingerprint(source_path)
                if not cached_layout or cached_layout.get("source_fingerprint") != fingerprint:
                    clip_refine.analyze_video_layout(
                        client_v,
                        getattr(self, "_ffmpeg", None),
                        source_path,
                        duration_ms=self._clip_duration(project_id),
                        cache_path=Path(project_root) / clip_refine.VISUAL_LAYOUT_FILENAME,
                        model=vision_model,
                        vision_source=vision_source,
                        work_dir=Path(self.cfg.cache_root) / "tmp" / ctx.job_id,
                    )
            except Exception as exc:  # noqa: BLE001 - 版式检测失败不阻断候选精析
                if isinstance(exc, WBError) and str(getattr(exc, "code", "")) == "LLM_BAD_REQUEST":
                    notes.append(f"整片版式检测未完成：{exc.message}")
                else:
                    notes.append(f"整片版式检测未完成，已跳过自动避让：{type(exc).__name__}: {exc}")
        if window is not None:
            window.report(0.0, "画面精析")
        packed = clip_refine.refine_candidates(
            subset,
            client=client_v,
            segments=segments,
            ffmpeg=getattr(self, "_ffmpeg", None),
            source_path=str(source.get("path") or ""),
            work_dir=Path(self.cfg.cache_root) / "tmp" / ctx.job_id,
            model=vision_model,
            vision_source=vision_source,
            on_progress=ctx.log,
            should_cancel=ctx.should_cancel,
        )
        if window is not None:
            window.report(1.0, "画面精析")
        notes.extend(packed["notes"])
        original = {str(row["id"]): row for row in subset if row.get("id")}
        wrote_any = False
        refined_written = 0
        for new in packed["candidates"]:
            row = original.get(str(new.get("id")))
            if not row:
                continue
            patch: dict[str, Any] = {}
            if int(new.get("score") or 0) != int(row.get("score") or 0):
                patch["score"] = int(new.get("score") or 0)
            old_title = str(row.get("title") or "").strip()
            new_title = str(new.get("title") or "").strip()
            if new_title and (
                not old_title or len(old_title) > chapters_export.BILIBILI_CHAPTER_TITLE_MAX
            ):
                clean_title = chapters_export.sanitize_bilibili_title(
                    new_title, max_len=chapters_export.BILIBILI_CHAPTER_TITLE_MAX
                )
                if clean_title and clean_title != old_title:
                    patch["title"] = clean_title
            if new.get("reason") and str(new["reason"]) != str(row.get("reason") or ""):
                patch["reason"] = str(new["reason"])[:200]
            note_data = dict(row.get("notes") or {}) if isinstance(row.get("notes"), dict) else {}
            status = new.get("refine_status")
            if status in ("vision", "skipped_static"):
                note_data["refined"] = True
                note_data["refine_status"] = str(status)
                best_cover = new.get("best_cover_ms")
                if isinstance(best_cover, (int, float)) and not isinstance(best_cover, bool):
                    note_data["best_cover_ms"] = int(best_cover)
                note_data["visual_terms"] = list(new.get("visual_terms") or [])
                note_data["visual_summary"] = str(new.get("visual_summary") or "")
                note_data["visual_model"] = vision_model
                patch["notes"] = note_data
            elif new.get("refined") or "score" in patch or "title" in patch:
                note_data["refined"] = True
                note_data.setdefault("refine_status", "vision")
                patch["notes"] = note_data
            if patch:
                try:
                    self.repo.candidate_update(str(new["id"]), **patch)
                    wrote_any = True
                    refined_written += 1
                except WBError as exc:
                    notes.append(f"候选 {new.get('id')} 精析结果写库失败：{exc.message}")
        if wrote_any:
            self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "refine"})
        job_id_text = str(getattr(ctx, "job_id", "") or "").strip()
        if job_id_text:
            job_tmp = Path(self.cfg.cache_root) / "tmp" / job_id_text
            for tmp_dir in (job_tmp / "layout_frames", job_tmp):
                try:
                    tmp_dir.rmdir()
                except OSError:
                    pass
        return notes, refined_written, vision_model, int(packed["audio"])

    def clip_highlights(
        self, candidate_id: str = "", count: int = 3, refine: bool | None = None
    ) -> dict[str, Any]:
        target = self.repo.candidate_get(candidate_id)
        if not target:
            raise WBError("NOT_FOUND", "找不到这个章节")
        if str(target.get("kind")) != "segment":
            raise WBError("VALIDATION", "只能对 segment 章节抽高光")
        if not self.repo.transcript_get(str(target["project_id"])):
            raise WBError("CONFLICT", "这个项目还没有字幕，先转录再挑切片")
        job = self.jobs.submit(
            "clip.highlights",
            str(target["project_id"]),
            {
                "candidate_id": candidate_id,
                "count": max(1, min(10, int(count))),
                "refine": refine,
            },
        )
        return {"job": job}

    def _highlights_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        candidate_id = str(payload.get("candidate_id") or "")
        target = self.repo.candidate_get(candidate_id)
        if not target:
            raise WBError("NOT_FOUND", "找不到这个章节")
        if str(target.get("kind")) != "segment":
            raise WBError("VALIDATION", "只能对 segment 章节抽高光")
        project_id = str(target["project_id"])
        project = self.repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "找不到这个项目")
        transcript = self.repo.transcript_get(project_id)
        segments = list((transcript or {}).get("segments") or [])
        if not segments:
            raise WBError("CONFLICT", "这个项目还没有字幕，先转录再挑切片")
        duration_ms = self._clip_duration(project_id)
        ranges_limits = self._ranges_limits()
        tolerance_ms = int(self.cfg.clip.snap_tolerance_ms)
        heat_map, heat_notes = self._clip_heat_buckets(ctx, project)
        client, model = self._clip_client()
        chapter = {
            "id": target["id"],
            "start_ms": target["start_ms"],
            "end_ms": target["end_ms"],
            "ranges": target.get("ranges")
            or [{"start_ms": target["start_ms"], "end_ms": target["end_ms"]}],
            "title": target.get("title") or "",
            "reason": target.get("reason") or "",
            "notes": target.get("notes") or {},
        }
        hl_window = _ProgressWindow(ctx, 0.0, 0.7)
        found = clip_longform.extract_chapter_highlights(
            chapter,
            segments,
            client=client,
            duration_ms=duration_ms,
            count=int(payload.get("count") or 3),
            ranges_limits=ranges_limits,
            tolerance_ms=tolerance_ms,
            precomputed_heat=heat_map,
            model=model,
            retries=1,
            on_progress=ctx.log,
            on_ratio=hl_window.report,
            should_cancel=ctx.should_cancel,
        )
        hl_window.report(1.0, "章内高光")
        # 只清该章下未锁定的 AI 高光；绝不碰其他章节、locked 与 manual。
        cleared = self.repo.candidate_clear(
            project_id,
            kinds=["highlight"],
            parent_id=candidate_id,
            exclude_origins=["topic_compile"],
        )
        rows = [self._highlight_row(candidate_id, item) for item in found]
        created = [self.repo.candidate_insert(project_id, **row) for row in rows]
        flag = payload.get("refine")
        v_notes, refined, vision_model, audio_used = self._refine_rows_with_vision(
            ctx,
            project_id,
            created,
            segments,
            flag=flag,
            window=_ProgressWindow(ctx, 0.7, 1.0),
        )
        self.events.emit_now(
            "clip.updated",
            {"project_id": project_id, "reason": "highlights", "candidate_id": candidate_id},
        )
        return {
            "project_id": project_id,
            "candidate_id": candidate_id,
            "added": len(created),
            "cleared": cleared,
            "notes": (heat_notes + v_notes)[:12],
            "refined": refined,
            "vision_model": vision_model,
            "audio_analyzed": audio_used,
        }

    @staticmethod
    def _row_label(row: dict[str, Any]) -> str:
        """告警文案里的章节名：内存行还没落库，没有 id 时退回临时键。"""
        return str(row.get("title") or row.get("id") or row.get("_key") or "该章")

    @staticmethod
    def _insert_row(row: dict[str, Any]) -> dict[str, Any]:
        """落库前剥掉内存专用键（_key 只给并发 worker 的告警文案用）。"""
        return {key: value for key, value in row.items() if not key.startswith("_")}

    @staticmethod
    def _recompute_chapter_envelopes(
        chapters: list[dict[str, Any]] | None,
        sections: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        """大章包络按当前小节坐标重算（决策 #7：坐标只从子小节来）。

        去水会改小节的 start/end，所以落库前必须重算一次，否则大章还包着去水前的
        旧区间；同时把 section_indexes 收成有效下标。
        """
        out: list[dict[str, Any]] = []
        for chapter in chapters or []:
            indexes = [
                int(index)
                for index in (chapter.get("section_indexes") or [])
                if 0 <= int(index) < len(sections)
            ]
            if not indexes:
                continue
            start = min(int(sections[index].get("start_ms") or 0) for index in indexes)
            end = max(int(sections[index].get("end_ms") or 0) for index in indexes)
            if end <= start:
                continue
            patched = dict(chapter)
            patched["start_ms"] = start
            patched["end_ms"] = end
            patched["section_indexes"] = indexes
            out.append(patched)
        return out

    def _chapter_rows_from_clusters(
        self,
        project_id: str,
        chapters: list[dict[str, Any]] | None,
        created_sections: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        """把 REDUCE 聚出的大章落成 tier="chapter" 的 segment，并回挂小节的 parent_id。

        大章坐标来自 clip_longform._realign_chapters 的硬算包络（吸附后小节的 min/max），
        这里只做「下标 → 真实 id」的映射与两次落库，不重新算时间。父子 ranges 各自
        独立（决策 #6）：改大章不会动小节，反之亦然。
        """
        out: list[dict[str, Any]] = []
        for chapter in chapters or []:
            indexes = [
                int(i)
                for i in (chapter.get("section_indexes") or [])
                if 0 <= int(i) < len(created_sections)
            ]
            if not indexes:
                continue
            start = int(chapter.get("start_ms") or 0)
            end = int(chapter.get("end_ms") or start)
            if end <= start:
                continue
            notes = {
                "origin": str(chapter.get("origin") or "llm"),
                "tier": "chapter",
                "thesis": str(chapter.get("thesis") or "").strip()[:300],
                "mode": "chunked",
                "section_ids": [str(created_sections[i]["id"]) for i in indexes],
            }
            row = self.repo.candidate_insert(
                project_id,
                kind="segment",
                start_ms=start,
                end_ms=end,
                score=int(chapter.get("score") or 0),
                title=chapters_export.sanitize_bilibili_title(
                    str(chapter.get("title") or "大章").strip()
                )
                or "大章",
                reason=str(chapter.get("thesis") or "").strip()[:300],
                tags=list(chapter.get("tags") or []),
                source="ai",
                notes=notes,
                ranges=[{"start_ms": start, "end_ms": end}],
            )
            for index in indexes:
                section = created_sections[index]
                section_notes = dict(section.get("notes") or {})
                section_notes["tier"] = "section"
                section_notes.pop("chapter_key", None)
                self.repo.candidate_update(
                    str(section["id"]), parent_id=str(row["id"]), notes=section_notes
                )
            out.append(row)
        return out

    def _compact_one(
        self,
        ctx: JobContext,
        row: dict[str, Any],
        segments: list[dict[str, Any]],
        *,
        client: Any,
        duration_ms: int,
        level: str,
        tolerance_ms: int,
        heat_map: dict[int, int],
        model: str,
        on_ratio: Any = None,
    ) -> dict[str, Any] | None:
        """单章去水（并发 worker）。失败只跳过该章，绝不让整片作废（决策 #8）。"""
        try:
            return clip_longform.compact_chapter(
                row,
                segments,
                client=client,
                duration_ms=duration_ms,
                level=level,
                min_keep_ms=int(self.cfg.clip.compact_min_keep_seconds) * 1000,
                min_cut_gap_ms=int(self.cfg.clip.compact_min_cut_gap_seconds) * 1000,
                max_ranges=int(self.cfg.clip.compact_max_ranges),
                tolerance_ms=tolerance_ms,
                chunk_minutes=int(self.cfg.clip.chunk_minutes),
                overlap_seconds=int(self.cfg.clip.chunk_overlap_seconds),
                precomputed_heat=heat_map,
                model=model,
                retries=1,
                on_progress=ctx.log,
                on_ratio=on_ratio,
                should_cancel=ctx.should_cancel,
                # 本函数是调度器 worker：429 必须冒到 run_batches_concurrently，
                # 否则限流退避与降并发整条链路失效（下面 except 里显式放行）。
                propagate_rate_limit=True,
            )
        except subtitle_concurrency_mod.RateLimitSignal:
            raise
        except WBError as exc:
            if exc.code == "CANCELED":
                raise
            return {
                "skipped": True,
                "note": f"「{self._row_label(row)}」去水失败，已保留原区间：{exc.message}",
            }
        except Exception as exc:  # noqa: BLE001 - 单章失败不许作废整片
            return {
                "skipped": True,
                "note": f"「{self._row_label(row)}」去水失败，已保留原区间：{exc}",
            }

    def _highlights_one(
        self,
        ctx: JobContext,
        row: dict[str, Any],
        segments: list[dict[str, Any]],
        *,
        client: Any,
        duration_ms: int,
        ranges_limits: dict[str, tuple[int, int]],
        tolerance_ms: int,
        heat_map: dict[int, int],
        model: str,
        on_ratio: Any = None,
    ) -> list[dict[str, Any]]:
        """单章抽高光（并发 worker）。章内已有规则兜底，这里只兜「连兜底都炸」。"""
        chapter = {
            # 内存行还没有真实 id：用临时键占位，落库后再按 created 的真实 id 回挂。
            "id": row.get("id") or row.get("_key") or "",
            "start_ms": row["start_ms"],
            "end_ms": row["end_ms"],
            "ranges": row.get("ranges") or [{"start_ms": row["start_ms"], "end_ms": row["end_ms"]}],
            "title": row.get("title") or "",
            "reason": row.get("reason") or "",
            "notes": row.get("notes") or {},
        }
        try:
            return clip_longform.extract_chapter_highlights(
                chapter,
                segments,
                client=client,
                duration_ms=duration_ms,
                count=3,
                ranges_limits=ranges_limits,
                tolerance_ms=tolerance_ms,
                precomputed_heat=heat_map,
                model=model,
                retries=1,
                on_progress=ctx.log,
                on_ratio=on_ratio,
                should_cancel=ctx.should_cancel,
                # 同 _compact_one：调度器 worker 内必须让 429 冒出去。
                propagate_rate_limit=True,
            )
        except subtitle_concurrency_mod.RateLimitSignal:
            raise
        except WBError as exc:
            if exc.code == "CANCELED":
                raise
            ctx.log(f"「{self._row_label(row)}」抽高光失败，已跳过：{exc.message}")
            return []
        except Exception as exc:  # noqa: BLE001 - 单章失败不许作废整片
            ctx.log(f"「{self._row_label(row)}」抽高光失败，已跳过：{exc}")
            return []

    def _log_highlight_exhausted(
        self, ctx: JobContext, row: dict[str, Any], error: Any
    ) -> list[dict[str, Any]]:
        """并发高光的 429 重试耗尽：记 warning + 任务日志，返回空结果，不炸整片。"""
        note = f"「{self._row_label(row)}」抽高光限流耗尽，已跳过：{error}"
        self.logger.warning(note)
        ctx.log(note)
        return []

    def _analyze_chunked_job(
        self,
        ctx: JobContext,
        project_id: str,
        segments: list[dict[str, Any]],
        duration_ms: int,
        summary_context: str,
        heat_map: dict[int, int],
        heat_notes: list[str],
        ranges_limits: dict[str, tuple[int, int]],
        tolerance_ms: int,
        stage: str,
        client: Any,
        model: str,
        *,
        refine: bool | None = None,
        compact: bool = False,
        compact_level: str = "",
        chapter_granularity: str = "",
    ) -> dict[str, Any]:
        # 决策 #8 的进度权重：仅树 = 树 0–95% + 落库 95–100%；
        # 一键全片 = 树 0–45% + 去水 45–70% + 高光 70–90% + 精析 90–100%。
        tree_top = 0.95 if stage == "chapters" else 0.45
        window = _ProgressWindow(ctx, 0.0, tree_top)
        out = clip_longform.analyze_chapters(
            segments,
            client=client,
            duration_ms=duration_ms,
            chunk_minutes=int(self.cfg.clip.chunk_minutes),
            overlap_seconds=int(self.cfg.clip.chunk_overlap_seconds),
            concurrency=int(self.cfg.clip.concurrency),
            tolerance_ms=tolerance_ms,
            min_chapter_ms=int(self.cfg.clip.segment_min_seconds) * 1000,
            precomputed_heat=heat_map,
            summary_context=summary_context,
            chapter_granularity=str(chapter_granularity or self.cfg.clip.chapter_granularity),
            model=model,
            retries=1,
            on_progress=ctx.log,
            on_ratio=window.report,
            should_cancel=ctx.should_cancel,
        )
        notes = heat_notes + list(out["notes"])
        if stage == "chapters":
            # 决策 #8：落库前最后一道取消闸。取消 = 零覆写，旧候选一条都不许动。
            ctx.check_cancel()
            cleared = self.repo.candidate_clear(project_id, exclude_origins=["topic_compile"])
            rows = self._chapter_rows(out["candidates"])
            created = [
                self.repo.candidate_insert(project_id, **self._insert_row(row)) for row in rows
            ]
            chapters_created = self._chapter_rows_from_clusters(
                project_id, out.get("chapters"), created
            )
            window.report(1.0, "写入章节树")
            ctx.progress(1.0, "写入章节树完成")
            ctx.log(
                f"分块分章 {out['chunk_count']} 块 → {len(created)} 小节 / "
                f"{len(chapters_created)} 大章，清掉旧候选 {cleared} 条"
            )
            self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "chapters"})
            return {
                "project_id": project_id,
                "mode": "chunked",
                "stage": "chapters",
                "added": len(created) + len(chapters_created),
                "cleared": cleared,
                "sections": len(created),
                "chapters": len(chapters_created),
                "highlights": 0,
                "chunk_count": out["chunk_count"],
                "source": out["source"],
                "dropped": out["dropped"],
                "notes": notes[:12],
                "model": out.get("model") or model,
                "refined": 0,
                "vision_model": "",
                "audio_analyzed": 0,
            }
        # 决策 #8 的零覆写：stage=full 时 MAP / REDUCE / 去水 / 高光全部只在**内存**里跑，
        # 一步都不碰库；任何一步取消都让旧候选原封不动。落库集中在最后一次性完成。
        sections: list[dict[str, Any]] = [
            self._insert_row(row) for row in self._chapter_rows(out["candidates"])
        ]
        for index, row in enumerate(sections):
            row["_key"] = f"sec{index}"
        compacted_count = 0
        if compact:
            level = str(compact_level or self.cfg.clip.compact_level)
            if level not in clip_longform.COMPACT_LEVELS:
                raise WBError(
                    "VALIDATION",
                    "compact_level 只能是 " + " / ".join(clip_longform.COMPACT_LEVELS),
                )
            compact_window = _ProgressWindow(ctx, 0.45, 0.70)
            packed_all, compact_canceled = subtitle_concurrency_mod.run_batches_concurrently(
                list(sections),
                lambda row: self._compact_one(
                    ctx,
                    row,
                    segments,
                    client=client,
                    duration_ms=duration_ms,
                    level=level,
                    tolerance_ms=tolerance_ms,
                    heat_map=heat_map,
                    model=model,
                ),
                concurrency=int(self.cfg.clip.concurrency),
                cancel=ctx.should_cancel,
                on_progress=lambda done, total: compact_window.report(
                    done / max(1, total), f"去水 {done}/{total}"
                ),
                on_log=ctx.log,
                on_rate_limit_exhausted=lambda row, err: {
                    "skipped": True,
                    "note": f"「{self._row_label(row)}」去水限流耗尽，已保留原区间：{err}",
                },
            )
            if compact_canceled or ctx.should_cancel():
                ctx.check_cancel()
            for row, packed in zip(sections, packed_all, strict=False):
                if not packed:
                    continue
                if packed.get("skipped"):
                    notes.append(str(packed.get("note") or "一章去水失败，已保留原区间"))
                    continue
                merged_notes = dict(row.get("notes") or {})
                merged_notes["original_ranges"] = packed["original_ranges"]
                merged_notes["dropped_ranges"] = packed["dropped_ranges"]
                merged_notes["compact_level"] = level
                row["ranges"] = packed["ranges"]
                row["start_ms"] = (
                    packed["ranges"][0]["start_ms"] if packed["ranges"] else row["start_ms"]
                )
                row["end_ms"] = (
                    packed["ranges"][-1]["end_ms"] if packed["ranges"] else row["end_ms"]
                )
                row["notes"] = merged_notes
                notes.extend(packed["notes"])
                compacted_count += 1
        highlight_window = _ProgressWindow(ctx, 0.70, 0.90)
        found_all, hi_canceled = subtitle_concurrency_mod.run_batches_concurrently(
            list(sections),
            lambda row: self._highlights_one(
                ctx,
                row,
                segments,
                client=client,
                duration_ms=duration_ms,
                ranges_limits=ranges_limits,
                tolerance_ms=tolerance_ms,
                heat_map=heat_map,
                model=model,
            ),
            concurrency=int(self.cfg.clip.concurrency),
            cancel=ctx.should_cancel,
            on_progress=lambda done, total: highlight_window.report(
                done / max(1, total), f"高光 {done}/{total}"
            ),
            on_log=ctx.log,
            on_rate_limit_exhausted=lambda row, err: self._log_highlight_exhausted(ctx, row, err),
        )
        if hi_canceled or ctx.should_cancel():
            ctx.check_cancel()
        # 高光暂存在小节的内存行上：落库时要换成真实的 section id，不能提前拼。
        pending_highlights: list[tuple[dict[str, Any], dict[str, Any]]] = []
        for chapter_row, found in zip(sections, found_all, strict=False):
            for item in found or []:
                pending_highlights.append((chapter_row, item))
        # 去水改了小节的 start/end，大章包络必须按**当前**小节重算一次再落库。
        chapters = self._recompute_chapter_envelopes(out.get("chapters"), sections)
        # 决策 #8：到这里为止数据库一个字节都没动。最后一道取消闸之后才允许写。
        ctx.check_cancel()
        cleared = self.repo.candidate_clear(project_id, exclude_origins=["topic_compile"])
        created = [
            self.repo.candidate_insert(project_id, **self._insert_row(row)) for row in sections
        ]
        chapters_created = self._chapter_rows_from_clusters(project_id, chapters, created)
        by_key = {str(row.get("_key")): made for row, made in zip(sections, created, strict=False)}
        highlight_rows: list[dict[str, Any]] = []
        for chapter_row, item in pending_highlights:
            parent = by_key.get(str(chapter_row.get("_key")))
            if parent is None:
                continue
            highlight_rows.append(self._highlight_row(str(parent["id"]), item))
        created_highlights = [
            self.repo.candidate_insert(project_id, **self._insert_row(row))
            for row in highlight_rows
        ]
        ctx.log(
            f"分块分章 {out['chunk_count']} 块 → {len(created)} 小节 / "
            f"{len(chapters_created)} 大章 / {len(created_highlights)} 高光，"
            f"清掉旧候选 {cleared} 条"
        )
        all_rows = created + created_highlights
        refine_window = _ProgressWindow(ctx, 0.90, 1.0)
        v_notes, refined, vision_model, audio_used = self._refine_rows_with_vision(
            ctx, project_id, all_rows, segments, flag=refine, window=refine_window
        )
        notes = notes + v_notes
        self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "analyze"})
        return {
            "project_id": project_id,
            "mode": "chunked",
            "stage": "full",
            "added": len(created) + len(chapters_created) + len(created_highlights),
            "cleared": cleared,
            "sections": len(created),
            "chapters": len(chapters_created),
            "highlights": len(created_highlights),
            "compacted": compacted_count,
            "chunk_count": out["chunk_count"],
            "source": out["source"],
            "dropped": out["dropped"],
            "notes": notes[:12],
            "model": out.get("model") or model,
            "refined": refined,
            "vision_model": vision_model,
            "audio_analyzed": audio_used,
        }

    # ------------------------------------------------------ C1 去水 / C2 主题 / 手动精析

    def clip_compact(
        self,
        candidate_id: str = "",
        level: str = "",
        min_keep_ms: int | None = None,
        min_cut_gap_ms: int | None = None,
    ) -> dict[str, Any]:
        target = self.repo.candidate_get(candidate_id)
        if not target:
            raise WBError("NOT_FOUND", "找不到这个候选")
        if str(target.get("kind")) != "segment":
            raise WBError("VALIDATION", "只能对 segment 章节做去水")
        if not self.repo.transcript_get(str(target["project_id"])):
            raise WBError("CONFLICT", "这个项目还没有字幕，先转录再挑切片")
        resolved = str(level or self.cfg.clip.compact_level)
        if resolved not in ("light", "standard", "aggressive"):
            raise WBError("VALIDATION", "level 只能是 light / standard / aggressive")
        job = self.jobs.submit(
            "clip.compact",
            str(target["project_id"]),
            {
                "candidate_id": candidate_id,
                "level": resolved,
                "min_keep_ms": int(
                    min_keep_ms
                    if min_keep_ms is not None
                    else int(self.cfg.clip.compact_min_keep_seconds) * 1000
                ),
                "min_cut_gap_ms": int(
                    min_cut_gap_ms
                    if min_cut_gap_ms is not None
                    else int(self.cfg.clip.compact_min_cut_gap_seconds) * 1000
                ),
            },
        )
        return {"job": job}

    def _compact_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        candidate_id = str(payload.get("candidate_id") or "")
        target = self.repo.candidate_get(candidate_id)
        if not target:
            raise WBError("NOT_FOUND", "找不到这个候选")
        project_id = str(target["project_id"])
        project = self.repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "找不到这个项目")
        transcript = self.repo.transcript_get(project_id) or {}
        segments = list(transcript.get("segments") or [])
        if not segments:
            raise WBError("CONFLICT", "这个项目还没有字幕，先转录再挑切片")
        client, model = self._clip_client()
        heat_map, heat_notes = self._clip_heat_buckets(ctx, project)
        level = str(payload.get("level") or self.cfg.clip.compact_level)
        pack_window = _ProgressWindow(ctx, 0.0, 0.85)
        packed = clip_longform.compact_chapter(
            target,
            segments,
            client=client,
            duration_ms=self._clip_duration(project_id),
            level=level,
            min_keep_ms=int(payload["min_keep_ms"])
            if payload.get("min_keep_ms") is not None
            else 15_000,
            min_cut_gap_ms=int(payload["min_cut_gap_ms"])
            if payload.get("min_cut_gap_ms") is not None
            else 4_000,
            max_ranges=int(self.cfg.clip.compact_max_ranges),
            tolerance_ms=int(self.cfg.clip.snap_tolerance_ms),
            chunk_minutes=int(self.cfg.clip.chunk_minutes),
            overlap_seconds=int(self.cfg.clip.chunk_overlap_seconds),
            precomputed_heat=heat_map,
            model=model,
            retries=1,
            on_progress=ctx.log,
            on_ratio=pack_window.report,
            should_cancel=ctx.should_cancel,
        )
        pack_window.report(1.0, "章内去水")
        notes = dict(target.get("notes") or {})
        notes["original_ranges"] = packed["original_ranges"]
        notes["dropped_ranges"] = packed["dropped_ranges"]
        notes["compact_level"] = level
        updated = self.repo.candidate_update(
            candidate_id,
            ranges=packed["ranges"],
            start_ms=packed["ranges"][0]["start_ms"] if packed["ranges"] else target["start_ms"],
            end_ms=packed["ranges"][-1]["end_ms"] if packed["ranges"] else target["end_ms"],
            notes=notes,
        )
        self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "compact"})
        return {
            "candidate": updated,
            "level": level,
            "saved_ms": packed["saved_ms"],
            "saved_ratio": packed["saved_ratio"],
            "source": packed["source"],
            "notes": heat_notes + list(packed["notes"]),
        }

    def clip_compact_restore(self, candidate_id: str = "") -> dict[str, Any]:
        target = self.repo.candidate_get(candidate_id)
        if not target:
            raise WBError("NOT_FOUND", "找不到这个候选")
        notes = dict(target.get("notes") or {})
        original = notes.get("original_ranges")
        if not isinstance(original, list) or not original:
            return {"candidate": target}
        ranges = clip_ranges.normalize_ranges(original)
        notes.pop("original_ranges", None)
        notes.pop("dropped_ranges", None)
        notes.pop("compact_level", None)
        updated = self.repo.candidate_update(
            candidate_id,
            ranges=ranges,
            start_ms=ranges[0]["start_ms"] if ranges else target["start_ms"],
            end_ms=ranges[-1]["end_ms"] if ranges else target["end_ms"],
            notes=notes,
        )
        self.events.emit_now(
            "clip.updated", {"project_id": str(target["project_id"]), "reason": "restore"}
        )
        return {"candidate": updated}

    def clip_topic_compile(
        self,
        project_id: str = "",
        topic: str = "",
        max_duration_sec: int = 600,
        chapter_ids: list[str] | None = None,
    ) -> dict[str, Any]:
        project = self.repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "找不到这个项目")
        if not self.repo.transcript_get(project_id):
            raise WBError("CONFLICT", "这个项目还没有字幕，先转录再挑切片")
        if not str(topic or "").strip():
            raise WBError("VALIDATION", "topic 不能为空")
        if int(max_duration_sec) < 15:
            raise WBError("VALIDATION", "max_duration_sec 至少 15 秒")
        job = self.jobs.submit(
            "clip.topic.compile",
            project_id,
            {
                "project_id": project_id,
                "topic": str(topic).strip(),
                "max_duration_sec": int(max_duration_sec),
                "chapter_ids": list(chapter_ids or []),
            },
        )
        return {"job": job}

    def _topic_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        project_id = str(payload.get("project_id") or "")
        project = self.repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "找不到这个项目")
        transcript = self.repo.transcript_get(project_id) or {}
        segments = list(transcript.get("segments") or [])
        if not segments:
            raise WBError("CONFLICT", "这个项目还没有字幕，先转录再挑切片")
        client, model = self._clip_client()
        heat_map, _heat_notes = self._clip_heat_buckets(ctx, project)
        all_chapters = [
            c for c in self.repo.candidate_list(project_id) if c.get("kind") == "segment"
        ]
        # 默认不允许把上一次主题聚合产出的专题片当章节再次套娃；显式 chapter_ids
        # 是用户点名，保留全量以便按 ID 查找。
        if payload.get("chapter_ids"):
            chapters = all_chapters
        else:
            chapters = [
                c
                for c in all_chapters
                if str((c.get("notes") or {}).get("origin") or "") != "topic_compile"
            ]
        topic_window = _ProgressWindow(ctx, 0.0, 0.9)
        packed = clip_longform.compile_topic(
            str(payload.get("topic") or ""),
            segments,
            client=client,
            duration_ms=self._clip_duration(project_id),
            chapters=chapters,
            chapter_ids=list(payload.get("chapter_ids") or []) or None,
            max_duration_sec=int(payload.get("max_duration_sec") or 600),
            chunk_minutes=int(self.cfg.clip.chunk_minutes),
            overlap_seconds=int(self.cfg.clip.chunk_overlap_seconds),
            min_keep_ms=int(self.cfg.clip.compact_min_keep_seconds) * 1000,
            min_cut_gap_ms=int(self.cfg.clip.compact_min_cut_gap_seconds) * 1000,
            max_ranges=int(self.cfg.clip.compact_max_ranges),
            tolerance_ms=int(self.cfg.clip.snap_tolerance_ms),
            precomputed_heat=heat_map,
            model=model,
            retries=1,
            on_progress=ctx.log,
            on_ratio=topic_window.report,
            should_cancel=ctx.should_cancel,
        )
        topic_window.report(1.0, "主题成片")
        notes = dict(packed.get("notes") or {})
        notes["heat_bonus"] = int(packed.get("heat_bonus") or 0)
        inserted = self.repo.candidate_insert(
            project_id,
            kind="segment",
            start_ms=int(packed["start_ms"]),
            end_ms=int(packed["end_ms"]),
            score=int(packed.get("score") or 0),
            title=str(packed.get("title") or ""),
            reason=str(packed.get("reason") or ""),
            quote=str(packed.get("quote") or ""),
            tags=list(packed.get("tags") or []),
            source="ai",
            notes=notes,
            ranges=packed["ranges"],
        )
        self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "topic_compile"})
        # 限流/召回降级必须能被人看见：任务结果带 notes，同 _analyze_chunked_job 的口径。
        return {
            "candidate": inserted,
            "source": packed.get("source"),
            "notes": list(packed.get("llm_notes") or []),
        }

    def clip_refine(self, candidate_id: str = "") -> dict[str, Any]:
        target = self.repo.candidate_get(candidate_id)
        if not target:
            raise WBError("NOT_FOUND", "找不到这个候选")
        # 显式手动精析：tasks.vision 留空时直接回落当前默认模型（需支持看图）。
        self._explicit_vision_client()
        job = self.jobs.submit(
            "clip.refine",
            str(target["project_id"]),
            {"candidate_id": candidate_id},
        )
        return {"job": job}

    def _refine_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        candidate_id = str(payload.get("candidate_id") or "")
        target = self.repo.candidate_get(candidate_id)
        if not target:
            raise WBError("NOT_FOUND", "找不到这个候选")
        project_id = str(target["project_id"])
        transcript = self.repo.transcript_get(project_id) or {}
        segments = list(transcript.get("segments") or [])
        if not segments:
            raise WBError("CONFLICT", "这个项目还没有字幕，先转录再挑切片")
        ok, refined, vision_model, audio_used = self._refine_rows_with_vision(
            ctx, project_id, [target], segments, flag=True, manual=True
        )
        updated = self.repo.candidate_get(candidate_id) or target
        self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "refine"})
        return {
            "candidate": updated,
            "refined": refined,
            "vision_model": vision_model,
            "audio_analyzed": audio_used,
            "notes": list(ok),
        }

    def clip_visual_layout(self, project_id: str = "", force: bool = False) -> dict[str, Any]:
        project = self.repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "找不到这个项目")
        root_dir = str(project.get("root_dir") or "")
        source_path = self._source_file(project_id)
        client_v, vision_model, vision_source = self._explicit_vision_client()
        layout, cache_hit = clip_refine.analyze_video_layout(
            client_v,
            getattr(self, "_ffmpeg", None),
            source_path,
            duration_ms=self._clip_duration(project_id),
            cache_path=Path(root_dir) / clip_refine.VISUAL_LAYOUT_FILENAME,
            force=bool(force),
            model=vision_model,
            work_dir=Path(self.cfg.cache_root) / "tmp" / f"layout-{project_id}",
            vision_source=vision_source,
        )
        self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "visual_layout"})
        return {"visual_layout": layout, "cache_hit": bool(cache_hit)}

    def clip_candidates(self, id: str = "") -> dict[str, Any]:
        project = self.repo.project_get(id)
        if not project:
            raise WBError("NOT_FOUND", "找不到这个项目")
        transcript = self.repo.transcript_get(id) or {}
        segments = list(transcript.get("segments") or [])
        # 磁吸线：句首/句尾都算一条，前端拖动时就往这些点上贴。
        # 在这里算而不是让前端自己扫字幕，是为了和 P3-02 的吸附用同一份坐标。
        edges = sorted(
            {int(seg.get("start_ms") or 0) for seg in segments}
            | {int(seg.get("end_ms") or 0) for seg in segments}
        )
        decorated = self._decorate(project)
        sources = [item for item in self.repo.asset_list(id) if item.get("kind") == "source"]
        source = sources[0] if sources else {}
        frame_ms = self._clip_frame_ms(id)
        long_count = 0
        max_chars = 0
        max_dur_ms = 0
        for seg in segments:
            chars = len(str(seg.get("text") or "").strip())
            dur = max(0, int(seg.get("end_ms") or 0) - int(seg.get("start_ms") or 0))
            if chars > max_chars:
                max_chars = chars
            if dur > max_dur_ms:
                max_dur_ms = dur
            if chars > 44 or dur > 12_000:
                long_count += 1
        return {
            "project": decorated,
            "duration_ms": self._clip_duration(id),
            # 界面算 ±1 帧、后端对齐切点都用这一个值，别让两边各猜一次
            "frame_ms": frame_ms,
            "fps": round(1000.0 / frame_ms, 3) if frame_ms else 0.0,
            "has_transcript": bool(segments),
            "subtitle_health": {
                "count": len(segments),
                "long_count": long_count,
                "max_chars": max_chars,
                "max_dur_ms": max_dur_ms,
            },
            "danmaku_buckets_count": len(
                danmaku_core.load_heat_buckets(str(project.get("root_dir") or ""))[0]
            ),
            "recommended_mode": clip_longform.recommend_analyze_mode(
                segments, self._clip_duration(id)
            ),
            "boundaries": edges,
            # 前端要拿这个路径喂 <video>；没有源文件就返回空，界面提示"先把片子下下来"
            "source_path": str(source.get("path") or ""),
            # 竖屏要用：安全区坐标给预览画遮罩，focus 给时间轴按点
            "safe_area": reframe.safe_area(),
            "focus": self._load_focus(id),
            "candidates": self.repo.candidate_list(id),
            "visual_layout": clip_refine.read_visual_layout(str(project.get("root_dir") or "")),
        }

    def _clip_frame_ms(self, project_id: str) -> int:
        """一帧多少毫秒。

        P3-04 的验收是"切点误差 ≤ 1 帧"，而帧长只有片源知道（25/30/29.97/60 都常见）。
        探不到就按 40ms（25fps）算——误差上限仍是一帧，界面上也会写清是估算值。
        """
        project = self.repo.project_get(project_id)
        if not project:
            return 40
        sources = [
            item for item in self.repo.asset_list(project_id) if item.get("kind") == "source"
        ]
        path = str((sources[0] if sources else {}).get("path") or "")
        if not path:
            return 40
        try:
            info = self._ffmpeg.probe(path)
        except Exception:  # noqa: BLE001 - 探测失败不该让界面挂掉
            return 40
        fps = float(getattr(info, "fps", 0) or 0)
        if fps <= 0.1:
            return 40
        return max(1, int(round(1000.0 / fps)))

    @staticmethod
    def _snap_frame(value: int, frame_ms: int) -> int:
        if frame_ms <= 0:
            return int(value)
        return int(round(int(value) / float(frame_ms))) * frame_ms

    def _clip_duration(self, project_id: str) -> int:
        """片长（毫秒）。

        优先用源视频探测到的时长；探不到（比如只有字幕、源文件被挪走）就退回
        "字幕最后一句的结束时间"——比 0 好得多：0 会让所有切点夹取失效，
        用户能拖到片尾之外去。
        """
        project = self.repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "找不到这个项目")
        probe = int(round(float(self._decorate(project).get("duration_sec") or 0) * 1000))
        if probe:
            return probe
        transcript = self.repo.transcript_get(project_id) or {}
        endings = [int(seg.get("end_ms") or 0) for seg in transcript.get("segments") or []]
        return max(endings) if endings else 0

    def clip_update(
        self,
        id: str = "",
        start_ms: int | None = None,
        end_ms: int | None = None,
        title: str | None = None,
        score: int | None = None,
        status: str = "",
        align: str = "",
        ranges: list[dict[str, Any]] | None = None,
        parent_id: str | None = None,
        subtitle: str | None = None,
    ) -> dict[str, Any]:
        current = self.repo.candidate_get(id)
        if not current:
            raise WBError("NOT_FOUND", "找不到这个候选", msg_code="err.CLIP_CANDIDATE_NOT_FOUND")
        duration = self._clip_duration(str(current["project_id"]))
        if align and align != "frame":
            raise WBError("VALIDATION", "align 只支持 frame")
        fields: dict[str, Any] = {}
        if ranges is not None:
            # 多段是权威坐标：规整 → 夹取 [0,duration] → 可选帧对齐 → 再规整 → 校验有效时长。
            norm = clip_ranges.normalize_ranges(ranges, duration_ms=duration)
            if not norm:
                raise WBError(
                    "VALIDATION", "ranges 不能为空：每段必须 end_ms > start_ms 且按时间升序"
                )
            if align == "frame":
                frame_ms = self._clip_frame_ms(str(current["project_id"]))
                norm = clip_ranges.normalize_ranges(
                    [
                        {
                            "start_ms": self._snap_frame(int(row["start_ms"]), frame_ms),
                            "end_ms": self._snap_frame(int(row["end_ms"]), frame_ms),
                            "label": row.get("label", ""),
                            "reason": row.get("reason", ""),
                        }
                        for row in norm
                    ],
                    duration_ms=duration,
                )
            if clip_ranges.effective_duration_ms(norm) < 400:
                raise WBError("VALIDATION", "切片至少要 0.4 秒", msg_code="err.CLIP_TOO_SHORT")
            fields["ranges"] = norm
            notes = dict(current.get("notes") or {})
            notes["edited_ms"] = True
            fields["notes"] = notes
        else:
            start = int(current["start_ms"] if start_ms is None else start_ms)
            end = int(current["end_ms"] if end_ms is None else end_ms)
            if align == "frame":
                frame_ms = self._clip_frame_ms(str(current["project_id"]))
                start = self._snap_frame(start, frame_ms)
                end = self._snap_frame(end, frame_ms)
            start = max(0, start)
            if duration:
                start = min(start, max(0, duration - 400))
                end = min(end, duration)
            if end - start < 400:
                raise WBError("VALIDATION", "切片至少要 0.4 秒", msg_code="err.CLIP_TOO_SHORT")
            if (start, end) != (int(current["start_ms"]), int(current["end_ms"])):
                fields["start_ms"] = start
                fields["end_ms"] = end
                notes = dict(current.get("notes") or {})
                notes["edited_ms"] = True
                fields["notes"] = notes
        if title is not None:
            fields["title"] = str(title).strip()[:80]
        if score is not None:
            fields["score"] = max(0, min(100, int(score)))
        if status:
            if status not in ("draft", "locked", "rejected"):
                raise WBError("VALIDATION", "状态只能是 draft / locked / rejected")
            fields["status"] = status
        if parent_id is not None:
            if parent_id == "":
                fields["parent_id"] = None
            else:
                parent = self.repo.candidate_get(parent_id)
                if (
                    not parent
                    or str(parent.get("project_id")) != str(current["project_id"])
                    or str(parent.get("kind")) != "segment"
                ):
                    raise WBError("VALIDATION", "parent_id 必须指向同项目存在的 segment 章节")
                if parent_id == id:
                    raise WBError("VALIDATION", "parent_id 不能指向自身")
                fields["parent_id"] = parent_id
        if subtitle is not None:
            # notes 是同一个 dict：前面分支可能已经写过 edited_ms，这里不能覆盖，
            # 所以先取 fields 里那份（若有）再补 subtitle，而不是重新 dict(current)。
            notes = dict(fields.get("notes") or current.get("notes") or {})
            cleaned = str(subtitle).strip()
            if cleaned:
                notes["subtitle"] = cleaned
            else:
                # 显式清空：键要删掉，留空串会让 _candidate_row 的回退链
                # 落到 summary/description 上，等于清不掉。
                notes.pop("subtitle", None)
            fields["notes"] = notes
        row = self.repo.candidate_update(id, **fields) if fields else current
        self.events.emit_now("clip.updated", {"project_id": row["project_id"], "reason": "update"})
        return {"candidate": row}

    def clip_create(
        self,
        project_id: str = "",
        kind: str = "highlight",
        start_ms: int = 0,
        end_ms: int = 0,
        title: str = "",
        align: str = "",
        subtitle: str = "",
    ) -> dict[str, Any]:
        duration = self._clip_duration(project_id)
        if kind not in clipper.RANGES:
            raise WBError("VALIDATION", "类型只能是 " + " / ".join(clipper.RANGES))
        start = int(start_ms)
        end = int(end_ms)
        if align:
            if align != "frame":
                raise WBError("VALIDATION", "align 只支持 frame")
            frame_ms = self._clip_frame_ms(project_id)
            start = self._snap_frame(start, frame_ms)
            end = self._snap_frame(end, frame_ms)
        start = max(0, start)
        if duration:
            start = min(start, max(0, duration - 400))
            end = min(end, duration)
        if end - start < 400:
            raise WBError("VALIDATION", "切片至少要 0.4 秒", msg_code="err.CLIP_TOO_SHORT")
        row = self.repo.candidate_insert(
            project_id,
            kind=kind,
            start_ms=start,
            end_ms=end,
            title=str(title).strip()[:80] or "手动切片",
            reason="手动新建",
            source="manual",
            notes={
                "raw_start_ms": start,
                "raw_end_ms": end,
                "boundary": "",
                "manual": True,
                **({"subtitle": str(subtitle).strip()} if str(subtitle).strip() else {}),
            },
        )
        self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "create"})
        return {"candidate": row}

    def clip_delete(self, id: str = "", cascade: bool = False) -> dict[str, Any]:
        """删候选。

        决策 #6：删大章给两种语义。``cascade=False``（默认）只删当前节点，直接子节点
        ``parent_id`` 置 None 上浮；``cascade=True`` 级联删未锁定的后代，**已锁定的
        子节点保留并上浮**——锁就是「别动我」的意思，级联也不许越过它。
        两种模式都返回 ``deleted`` 计数与 ``skipped``（因锁定而保留）计数。
        """
        current = self.repo.candidate_get(id)
        if not current:
            raise WBError("NOT_FOUND", "找不到这个候选", msg_code="err.CLIP_CANDIDATE_NOT_FOUND")
        project_id = str(current["project_id"])
        deleted_ids: list[str] = [id]
        skipped_ids: list[str] = []
        if cascade:
            # 逐层下探：每一层都把「已锁定」的节点留在原地并断开与待删父节点的挂靠。
            # visited 防环（脏数据里出现 A→B→A 时不能无限转）。
            visited: set[str] = {id}
            frontier = [str(child["id"]) for child in self._clip_children(project_id, id)]
            while frontier:
                next_frontier: list[str] = []
                for child_id in frontier:
                    if child_id in visited:
                        continue
                    visited.add(child_id)
                    node = self.repo.candidate_get(child_id)
                    if not node:
                        continue
                    if str(node.get("status") or "") == "locked":
                        skipped_ids.append(child_id)
                        continue
                    deleted_ids.append(child_id)
                    next_frontier.extend(
                        str(grand["id"]) for grand in self._clip_children(project_id, child_id)
                    )
                frontier = next_frontier
        # 先断开存活节点的挂靠，再删节点：顺序反了会留下指向已删 id 的 parent_id。
        # 必须覆盖**整棵树**里所有 parent_id 落在 deleted_ids 上的存活节点，不能只看
        # 直接子节点——三级树里「大章 → 小节（被删）→ 高光（locked）」的孙节点
        # 从来不是大章的直接子节点，只看 children 会把它指向已删的小节。
        deleted_set = set(deleted_ids)
        for row in self.repo.candidate_list(project_id):
            row_id = str(row.get("id"))
            if row_id in deleted_set:
                continue
            if str(row.get("parent_id") or "") in deleted_set:
                self.repo.candidate_update(row_id, parent_id=None)
        for candidate_id in deleted_ids:
            self.repo.candidate_delete(candidate_id)
        self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "delete"})
        return {
            "deleted": id,
            "deleted_count": len(deleted_ids),
            "skipped": skipped_ids,
            "skipped_count": len(skipped_ids),
            "cascade": bool(cascade),
        }

    def _clip_leaf_segments(
        self,
        project_id: str,
        row: dict[str, Any],
        *,
        _seen: set[str] | None = None,
    ) -> list[dict[str, Any]]:
        """递归展平出 row 下的叶子 segment（无子 segment 的 segment 自身）。

        严格 2 级树下叶子就是子小节；历史遗留 3 级树也能拿到孙节点而不丢章。
        叶子按 start_ms 稳定排序，按 id 去重。
        """
        seen = _seen if _seen is not None else set()
        row_id = str(row.get("id") or "")
        if not row_id or row_id in seen:
            return []
        seen.add(row_id)
        sub_segments = [
            child
            for child in self._clip_children(project_id, row_id)
            if str(child.get("kind")) == "segment"
        ]
        if not sub_segments:
            return [row]
        sub_segments.sort(key=lambda r: (int(r.get("start_ms") or 0), int(r.get("end_ms") or 0)))
        leaves: list[dict[str, Any]] = []
        out_seen: set[str] = set()
        for child in sub_segments:
            for leaf in self._clip_leaf_segments(project_id, child, _seen=seen):
                lid = str(leaf.get("id") or "")
                if lid and lid not in out_seen:
                    out_seen.add(lid)
                    leaves.append(leaf)
        return leaves

    def _clip_chapter_source_rows(
        self,
        project_id: str,
        candidate: dict[str, Any],
        *,
        ranges: list[dict[str, Any]],
        prefer_children: bool = False,
    ) -> list[dict[str, Any]]:
        """这一条切片里出现的章节，**源片坐标**、按起点排好。

        三种来源，语义完全不同：

        1. 合并导出（候选带 merged_from）→ 有子 segment 的源候选展平取其叶子
           子小节，无子 segment 的取源候选自身，按 id 去重；
        2. 候选本身是 segment（章节/小节）→ 它自己 + 它的叶子子小节（或仅叶子）。
        3. 候选是 highlight / 自定义主题 → 它本身没有章节语义，取时间上覆盖到的。

        这里只回源片坐标，**不做时间轴映射**：映射有两种用途（HUD 事件走
        remap_chapters_to_timeline、章节文本走 map_chapters_to_timeline），
        两者对短章的处理不同，所以映射交给各自的调用方。
        """
        child_segments = [
            row
            for row in self._clip_children(project_id, str(candidate["id"]))
            if str(row.get("kind")) == "segment"
        ]
        children = [
            row
            for row in (self._clip_leaf_segments(project_id, candidate) if child_segments else [])
            if str(row.get("id") or "") != str(candidate.get("id") or "")
        ] or child_segments
        source_rows: list[dict[str, Any]] = []
        merged_from = [str(x) for x in (candidate.get("merged_from") or [])]
        if str(candidate.get("chapter_scope") or "") == "project":
            # 整片合成体：章节就是项目里的顶层 segment，别再把合成体自己算进去。
            source_rows = [
                row
                for row in self.repo.candidate_list(project_id)
                if str(row.get("kind")) == "segment" and not row.get("parent_id")
            ]
            source_rows.sort(key=lambda r: int(r.get("start_ms") or 0))
        elif merged_from:
            added: set[str] = set()
            for cid in merged_from:
                row = self.repo.candidate_get(cid)
                if not row:
                    continue
                row_pid = str(row.get("project_id") or project_id)
                sub_segments = [
                    child
                    for child in self._clip_children(row_pid, cid)
                    if str(child.get("kind")) == "segment"
                ]
                expanded = self._clip_leaf_segments(row_pid, row) if sub_segments else [row]
                for item in expanded or [row]:
                    iid = str(item.get("id") or "")
                    if iid and iid not in added:
                        added.add(iid)
                        source_rows.append(item)
        elif str(candidate.get("kind")) == "segment":
            source_rows = children if (prefer_children and children) else [candidate, *children]
        else:
            for row in self.repo.candidate_list(project_id):
                if str(row.get("kind")) != "segment":
                    continue
                if not self._clip_overlaps(row, ranges):
                    continue
                source_rows.append(row)
            if not source_rows:
                source_rows = children
        rows = [
            {
                "title": str(row.get("title") or "章节").strip()[:80] or "章节",
                "subtitle": str(row.get("subtitle") or ""),
                "start_ms": int(row.get("start_ms") or 0),
                "end_ms": int(row.get("end_ms") or 0),
            }
            for row in source_rows
        ]
        rows.sort(key=lambda item: item["start_ms"])
        return rows

    def _clip_chapter_slots(
        self,
        project_id: str,
        candidate: dict[str, Any],
        *,
        ranges: list[dict[str, Any]],
        crossfade_ms: int,
        prefer_children: bool = False,
    ) -> list[dict[str, Any]]:
        """这一条切片里的章节，按**成片时间轴**排好（给章节文本/元数据用）。

        返回的每项带 index/title/subtitle/start_ms/end_ms，时间已经是成片时间轴
        （多段拼接时按累计时长重映射），不是源片时间。

        **HUD 事件不走这里**：卡片的时长规则（大卡夹紧、角标续接）由
        hud_overlay.remap_chapters_to_timeline 自己算，多绕一层只会得到两套口径。
        """
        from video_workbench.core import chapters_export, hud_overlay

        def _map_rows(raw_rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
            # 多段拼接必须走 map_chapters_to_timeline，否则第二段往后的章节卡会全部
            # 提前到错误位置（源片时间是连续的，成片时间是累计的）。
            if len(ranges) > 1:
                # 必须喂**普通 dict**：`map_chapters_to_timeline` 内部的 `_coerce_chapter`
                # 只认 dict 或 (start, end, title) 序列，`ChapterHudEntry` 是 dataclass，
                # 会被当成不认识的东西直接丢掉 → 返回空列表，章节卡一张都出不来。
                entries = [
                    {
                        "start_ms": row["start_ms"],
                        "end_ms": row["end_ms"],
                        "title": row["title"],
                        "subtitle": row["subtitle"],
                    }
                    for row in raw_rows
                ]
                mapped = hud_overlay.map_chapters_to_timeline(
                    entries,
                    ranges,
                    crossfade_ms=crossfade_ms,
                )
                built = [
                    {
                        "title": str(slot.title),
                        "subtitle": str(slot.subtitle),
                        "start_ms": int(slot.start_ms),
                        "end_ms": int(slot.start_ms) + int(slot.span_ms),
                    }
                    for slot in mapped
                ]
            else:
                start0 = int(ranges[0]["start_ms"])
                stop0 = int(ranges[0]["end_ms"])
                built = [
                    {
                        "title": row["title"],
                        "subtitle": row["subtitle"],
                        "start_ms": max(0, row["start_ms"] - start0),
                        "end_ms": max(0, min(row["end_ms"], stop0) - start0),
                    }
                    for row in raw_rows
                ]
            return [slot for slot in built if slot["end_ms"] > slot["start_ms"]]

        raw = self._clip_chapter_source_rows(
            project_id, candidate, ranges=ranges, prefer_children=prefer_children
        )
        slots = _map_rows(raw)
        if not slots and prefer_children and str(candidate.get("kind")) == "segment":
            fallback_row = {
                "title": str(candidate.get("title") or "章节").strip()[:80] or "章节",
                "subtitle": str(candidate.get("subtitle") or ""),
                "start_ms": int(candidate.get("start_ms") or 0),
                "end_ms": int(candidate.get("end_ms") or 0),
            }
            slots = _map_rows([fallback_row])
        return chapters_export.normalize_slots(slots)

    @staticmethod
    def _clip_overlaps(row: dict[str, Any], ranges: list[dict[str, Any]]) -> bool:
        """候选行与给定区间集合是否在时间上相交。"""
        row_ranges = row.get("ranges") or [
            {"start_ms": int(row.get("start_ms") or 0), "end_ms": int(row.get("end_ms") or 0)}
        ]
        for outer in row_ranges:
            for inner in ranges:
                left = int(outer["start_ms"]) < int(inner["end_ms"])
                right = int(outer["end_ms"]) > int(inner["start_ms"])
                if left and right:
                    return True
        return False

    def _clip_hud_events(
        self,
        project_id: str,
        candidate: dict[str, Any],
        *,
        ranges: list[dict[str, Any]],
        crossfade_ms: int,
        hud_mode: str,
        hud_style: str,
        hud_position: str,
        duration_sec: float,
        aspect: str = "16x9",
        source: str = "",
    ) -> list[dict[str, Any]]:
        """渲染章节卡 PNG，返回可直接喂给 exporter 的事件列表。

        **直接复用 hud_overlay.remap_chapters_to_timeline**，不在这里重写一套时长
        规则。那个函数是「大卡 → 迷你角标」两种模式的唯一 owner：

        - chapter_card：每章开头弹一张大卡，之后不显示；
        - card_and_badge：大卡之后接迷你角标，一直续到下一章起点或片尾，剩余
          不足 200ms 就不画；短章的大卡夹紧到本章长度，绝不越界压下一章。

        自己再算一遍必然漏掉其中一条——上一版「chapter_card 渲成了角标、
        card_and_badge 根本没生成角标」正是这么来的。

        PNG 落在 cache_root/hud/<candidate_id>/ 下：同一候选重复导出命中同一批文件
        （覆盖写，字节稳定），不会把 cache 撑爆。
        """
        from video_workbench.core import hud_overlay

        rows = self._clip_chapter_source_rows(
            project_id, candidate, ranges=ranges, prefer_children=True
        )
        out_dir = Path(self.cfg.cache_root) / "hud" / str(candidate["id"])
        out_dir.mkdir(parents=True, exist_ok=True)
        width, height = self._clip_hud_frame_size(aspect, source)

        def _render(source_rows: list[dict[str, Any]]) -> list[Any]:
            if not source_rows:
                return []
            return hud_overlay.remap_chapters_to_timeline(
                [
                    {
                        "start_ms": row["start_ms"],
                        "end_ms": row["end_ms"],
                        "title": row["title"],
                        "subtitle": row["subtitle"],
                    }
                    for row in source_rows
                ],
                ranges,
                crossfade_ms=crossfade_ms,
                mode=hud_mode,
                duration_ms=int(max(1.0, float(duration_sec)) * 1000),
                style=hud_style,
                position=hud_position,
                width=width,
                height=height,
                out_dir=out_dir,
            )

        events = _render(rows)
        # 子小节被去水剪空（或被 prefer_children 全部滤掉）时回落父大章自身出 01，
        # 与 _clip_chapter_slots 的 fallback 口径一致，绝不空卡或跳号。
        if not events and str(candidate.get("kind")) == "segment":
            events = _render(
                [
                    {
                        "title": str(candidate.get("title") or "章节").strip()[:80] or "章节",
                        "subtitle": str(candidate.get("subtitle") or ""),
                        "start_ms": int(candidate.get("start_ms") or 0),
                        "end_ms": int(candidate.get("end_ms") or 0),
                    }
                ]
            )
        if not events:
            return []
        return [
            {
                # 大卡与角标是两种东西，前端/结果统计必须能分开数：
                # card_and_badge 下一章会出 2 个事件，混成一个数看不出对不对。
                # 兼容新短名（001_pill.png）与历史缓存名（01_pill_标题.png）。
                "kind": "badge" if "_pill" in Path(str(event.image_path)).stem else "card",
                "image_path": str(event.image_path),
                "x": int(event.x),
                "y": int(event.y),
                "start_ms": int(event.start_ms),
                "end_ms": int(event.end_ms),
                # fade 必须带出去：丢了两件事会坏——角标的短淡变会变成长淡变
                # （看着像闪烁），短章大卡的淡出窗口会被 enable 硬切（卡片突然
                # 消失而不是淡出）。
                "fade_in_ms": int(event.fade_in_ms),
                "fade_out_ms": int(event.fade_out_ms),
                "layer": "hud",
            }
            for event in events
        ]

    def _clip_hud_frame_size(self, aspect: str, source: str = "") -> tuple[int, int]:
        """HUD 卡片要按**成片画幅**渲染，否则位置和尺寸都会错。

        - 竖屏：成片固定 1080×1920（reframe 的输出尺寸），不看源片。
        - 横屏：成片跟源片同尺寸。**必须探真实宽高**——1280×720 的源片用
          top_right 时，按 1920×1080 算出来的 x 会让卡片飞出画面外。
          探不到或探出非正数就回落 1920×1080。
        """
        if aspect == "9x16":
            return reframe.WIDTH, reframe.HEIGHT
        if source:
            try:
                info = self._ffmpeg.probe(source)
            except WBError:
                info = None
            if info is not None:
                width = int(getattr(info, "width", 0) or 0)
                height = int(getattr(info, "height", 0) or 0)
                if width > 0 and height > 0:
                    return width, height
        return 1920, 1080

    def _clip_chapters_meta(
        self,
        project_id: str,
        candidate_id: str,
        chapter_rows: list[dict[str, Any]],
        *,
        total_ms: int,
    ) -> str:
        """写 ffmetadata 文件，返回路径；没有章节时返回空串。"""
        from video_workbench.core import chapters_export

        if not chapter_rows:
            return ""
        project = self.repo.project_get(project_id) or {}
        target = (
            Path(str(project.get("root_dir") or "")) / "export" / f"chapters@{candidate_id}.txt"
        )
        target.parent.mkdir(parents=True, exist_ok=True)
        chapters_export.write_ffmetadata(target, chapter_rows, total_ms)
        return str(target)

    def _clip_children(self, project_id: str, parent_id: str) -> list[dict[str, Any]]:
        return [
            row
            for row in self.repo.candidate_list(project_id)
            if str(row.get("parent_id") or "") == str(parent_id)
        ]

    def clip_chapter_merge(
        self,
        project_id: str = "",
        section_ids: list[str] | None = None,
        title: str = "",
    ) -> dict[str, Any]:
        """把多个小节合并成一个大章（决策 #6 的手工合章）。

        约束：至少 2 条、同项目、全部是 ``segment``、不许重复 id、不许把某条的祖先
        也一起并进来（会成环）。新大章 ``parent_id=None``、``notes.tier="chapter"``，
        ``ranges`` 取各源有效去水区间的并集（保留水段空洞），起止取区间首尾。
        叶子小节直接回挂为 ``notes.tier="section"``；带子小节的源大章展平其叶子
        子小节挂到新大章下（严格 2 级树）并删除中间空壳，高光等非 segment 子节点
        一并迁到新大章。
        """
        return self._clip_merge_chapters_impl(project_id, section_ids, title, emit_event=True)

    def _clip_merge_chapters_impl(
        self,
        project_id: str,
        section_ids: list[str] | None,
        title: str,
        *,
        emit_event: bool = True,
        reason: str = "",
    ) -> dict[str, Any]:
        """clip_chapter_merge 的内部实现：emit_event=False 供批量收敛时抑制逐对事件。"""
        project = self.repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "找不到这个项目")
        wanted: list[str] = []
        for raw in section_ids or []:
            text = str(raw or "").strip()
            if text and text not in wanted:
                wanted.append(text)
        if len(wanted) < 2:
            raise WBError("VALIDATION", "合章至少要选 2 个小节")
        rows: list[dict[str, Any]] = []
        for section_id in wanted:
            row = self.repo.candidate_get(section_id)
            if not row:
                raise WBError("NOT_FOUND", f"找不到小节 {section_id}")
            if str(row.get("project_id")) != str(project_id):
                raise WBError("VALIDATION", "只能合并同一个项目里的小节")
            if str(row.get("kind")) != "segment":
                raise WBError("VALIDATION", "只有 segment 小节可以合并成大章")
            rows.append(row)
        chosen = {str(row["id"]) for row in rows}
        for row in rows:
            # 祖先环检查：被并节点不能是另一个被并节点的父/祖父……
            seen: set[str] = set()
            cursor = str(row.get("parent_id") or "")
            while cursor:
                if cursor in chosen:
                    raise WBError("VALIDATION", "不能把某条小节的上级节点一起合并进来")
                if cursor in seen:
                    break
                seen.add(cursor)
                parent = self.repo.candidate_get(cursor)
                cursor = str((parent or {}).get("parent_id") or "")
        rows.sort(key=lambda r: (int(r.get("start_ms") or 0), int(r.get("end_ms") or 0)))
        raw_ranges: list[dict[str, Any]] = []
        for row in rows:
            row_ranges = row.get("ranges") or [
                {"start_ms": int(row.get("start_ms") or 0), "end_ms": int(row.get("end_ms") or 0)}
            ]
            raw_ranges.extend(
                {"start_ms": int(seg["start_ms"]), "end_ms": int(seg["end_ms"])}
                for seg in row_ranges
            )
        merged_ranges = clip_ranges.normalize_ranges(raw_ranges)
        if not merged_ranges:
            raise WBError("VALIDATION", "这些小节的区间没有有效时长")
        start = int(merged_ranges[0]["start_ms"])
        end = int(merged_ranges[-1]["end_ms"])
        merged_title = str(title or "").strip()[:80]
        if not merged_title:
            first = str(rows[0].get("title") or "").strip()
            last = str(rows[-1].get("title") or "").strip()
            merged_title = (
                f"{first or '小节'} 等 {len(rows)} 节" if not last else f"{first} → {last}"
            )
            merged_title = merged_title[:80]
        scores = [int(row.get("score") or 0) for row in rows]
        chapter = self.repo.candidate_insert(
            project_id,
            kind="segment",
            start_ms=start,
            end_ms=end,
            score=max(scores) if scores else 0,
            title=merged_title,
            reason=str(reason or "").strip() or f"手工合并 {len(rows)} 个小节",
            source="manual",
            notes={
                "origin": "manual",
                "tier": "chapter",
                "mode": "manual_merge",
                "section_ids": [str(row["id"]) for row in rows],
            },
            ranges=merged_ranges,
        )
        updated: list[dict[str, Any]] = []
        updated_ids: set[str] = set()
        shell_ids: set[str] = set()
        new_chapter_id = str(chapter["id"])

        def _promote_segment(node: dict[str, Any]) -> None:
            nid = str(node["id"])
            if nid in updated_ids:
                return
            updated_ids.add(nid)
            notes = dict(node.get("notes") or {})
            notes["tier"] = "section"
            notes.pop("chapter_key", None)
            fresh = self.repo.candidate_update(nid, parent_id=new_chapter_id, notes=notes)
            updated.append(fresh or node)

        for row in rows:
            row_pid = str(row.get("project_id") or project_id)
            direct = self._clip_children(row_pid, str(row["id"]))
            sub_segments = [c for c in direct if str(c.get("kind")) == "segment"]
            if not sub_segments:
                # 被合并节点本身是叶子小节：直接保留为 M 下的直接子 section。
                _promote_segment(row)
                continue
            # 大章带下级 segment：先在原树上收集全部空壳，再把叶子挂到 M（若先迁走
            # 叶子，BFS 会因查不到子节点把中间壳误判成叶子而残留孤儿）。
            frontier = [str(c["id"]) for c in sub_segments]
            visited: set[str] = {str(row["id"])}
            row_shells: set[str] = {str(row["id"])}
            while frontier:
                next_frontier = []
                for cid in frontier:
                    if cid in visited:
                        continue
                    visited.add(cid)
                    kids = [
                        k
                        for k in self._clip_children(row_pid, cid)
                        if str(k.get("kind")) == "segment"
                    ]
                    if kids:
                        row_shells.add(cid)
                        next_frontier.extend(str(k["id"]) for k in kids)
                frontier = next_frontier
            shell_ids.update(row_shells)
            for leaf in self._clip_leaf_segments(row_pid, row):
                if str(leaf["id"]) not in row_shells:
                    _promote_segment(leaf)

        # 迁移所有仍挂在待删壳上的非 segment 子节点（如 highlight），防孤儿或误删。
        for candidate_row in self.repo.candidate_list(project_id):
            parent_id = str(candidate_row.get("parent_id") or "")
            cid = str(candidate_row.get("id") or "")
            if (
                parent_id in shell_ids
                and cid not in shell_ids
                and str(candidate_row.get("kind")) != "segment"
            ):
                self.repo.candidate_update(cid, parent_id=new_chapter_id)

        updated.sort(key=lambda r: (int(r.get("start_ms") or 0), int(r.get("end_ms") or 0)))
        chapter_notes = dict(chapter.get("notes") or {})
        chapter_notes["section_ids"] = [str(r["id"]) for r in updated]
        self.repo.candidate_update(new_chapter_id, notes=chapter_notes)
        for shell_id in sorted(shell_ids):
            self.repo.candidate_delete(shell_id)
        chapter = self.repo.candidate_get(new_chapter_id) or chapter
        if emit_event:
            self.events.emit_now(
                "clip.updated", {"project_id": project_id, "reason": "chapter_merge"}
            )
        return {
            "candidate": chapter,
            "chapter": chapter,
            "merged": len(updated),
            "sections": updated,
        }

    # ------------------------------------------------------------ 切片导出

    # ------------------------------------------------------- 切片文案与封面（P3-08）

    def _candidate_or_404(self, candidate_id: str) -> dict[str, Any]:
        candidate = self.repo.candidate_get(candidate_id)
        if not candidate:
            raise WBError("NOT_FOUND", "找不到这个切片候选")
        return candidate

    def _candidate_segments(self, candidate: dict[str, Any]) -> list[dict[str, Any]]:
        """候选区间内的字幕。区间里一句都没有（切点落在空隙）时退回全片。

        文案只需要"这段在讲什么"，不需要逐字对齐，所以宁可用全片也不能空着。
        """
        project_id = str(candidate.get("project_id") or "")
        transcript = self.repo.transcript_get(project_id) or {}
        segments = list(transcript.get("segments") or [])
        start = int(candidate.get("start_ms") or 0)
        end = int(candidate.get("end_ms") or 0)
        ranges = clip_ranges.normalize_ranges(candidate.get("ranges") or [])
        if len(ranges) > 1:
            inside = clip_ranges.filter_segments_for_ranges(segments, ranges)
        else:
            inside = [
                seg
                for seg in segments
                if int(seg.get("end_ms") or 0) > start and int(seg.get("start_ms") or 0) < end
            ]
        return inside or segments

    def _source_file(self, project_id: str) -> str:
        sources = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"]
        if not sources:
            raise WBError("CONFLICT", "这个项目还没有源视频，封面抽不了帧")
        return str(sources[0]["path"])

    def _source_file_or_empty(self, project_id: str) -> str:
        """同一份读法，但没源视频时返回空串（流水线里用来判断"能不能往下走"）。"""
        sources = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"]
        return str(sources[0]["path"]) if sources else ""

    def _clip_source_path(self, project_id: str) -> str:
        """项目的主源视频路径；没有源视频返回空串。

        只读场景（章节文本、卡片预览）不该因为「源视频还没导入」而报错——它们
        算的是时间轴，不需要解码画面。需要真源的地方自己再判空并报错。
        """
        for asset in self.repo.asset_list(project_id):
            if asset.get("kind") == "source":
                return str(asset.get("path") or "")
        return ""

    def _multirange_seam_ms(self, source: str, ranges: list[dict[str, Any]]) -> int:
        """多段导出实际可用的音频接缝长度；无音轨必须为 0，避免视频被多剪。"""
        if len(ranges) <= 1:
            return 0
        configured = max(0, int(self.cfg.clip.seam_crossfade_ms or 0))
        if configured <= 0:
            return 0
        has_audio = True
        try:
            probe = getattr(self._ffmpeg, "probe", None)
            if callable(probe):
                has_audio = bool(getattr(probe(source), "has_audio", True))
        except Exception:  # noqa: BLE001 - probe 不可用时按有音轨处理，保持旧口径
            has_audio = True
        if not has_audio:
            return 0
        min_subrange_ms = min(max(1, int(row["end_ms"]) - int(row["start_ms"])) for row in ranges)
        return max(0, min(configured, min_subrange_ms // 3))

    def clip_copy(self, candidate_id: str = "", regenerate: bool = False) -> dict[str, Any]:
        candidate = self._candidate_or_404(candidate_id)
        existing = dict(candidate.get("copy") or {})
        if existing.get("title") and not regenerate:
            # 已有文案就直接回：白烧一次请求换一个"差不多"的标题没有意义，
            # 要重写必须显式 regenerate（界面上就是"重新生成"按钮）。
            return {"candidate_id": candidate_id, "copy": existing, "reused": True}
        job = self.jobs.submit(
            "clip.copy",
            str(candidate.get("project_id") or ""),
            {"candidate_id": candidate_id, "regenerate": bool(regenerate)},
        )
        return {"candidate_id": candidate_id, "job": job, "reused": False}

    def _copy_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        candidate_id = str(payload.get("candidate_id") or "")
        candidate = self._candidate_or_404(candidate_id)
        project = self.repo.project_get(str(candidate.get("project_id") or "")) or {}
        segments = self._candidate_segments(candidate)
        client, model = self._clip_client()
        ctx.log("开始写文案")
        out = copywriter.generate(
            candidate,
            segments,
            client=client,
            project_title=str(project.get("title") or ""),
            model=model,
            on_progress=ctx.log,
        )
        if ctx.should_cancel():
            ctx.check_cancel()
        old = dict(candidate.get("copy") or {})
        copy = dict(out["copy"])
        copy.update(
            {
                "source": out["source"],
                "model": out.get("model") or "",
                "notes": list(out.get("notes") or [])[:8],
                "edited": False,
            }
        )
        # 封面不动：重写文案不该把用户挑好的那一帧弄丢
        if old.get("cover"):
            copy["cover"] = old["cover"]
        else:
            got = self._grab_cover(candidate, log=ctx.log)
            if got:
                copy["cover"] = got
        self.repo.candidate_update(candidate_id, copy=copy)
        self.events.emit_now(
            "clip.updated",
            {
                "project_id": candidate.get("project_id"),
                "candidate_id": candidate_id,
                "reason": "copy",
            },
        )
        ctx.log(f"文案好了（{out['source']}）")
        return {
            "candidate_id": candidate_id,
            "copy": copy,
            "source": out["source"],
            "attempts": out.get("attempts") or 1,
        }

    def _grab_cover(
        self, candidate: dict[str, Any], *, at_ms: int | None = None, log: Any = None
    ) -> dict[str, Any]:
        """抽一张封面。失败只记一笔——没有封面不该让文案任务整体失败。"""
        try:
            project_id = str(candidate.get("project_id") or "")
            project = self.repo.project_get(project_id)
            if not project:
                return {}
            old_cover = (candidate.get("copy") or {}).get("cover")
            if (
                at_ms is None
                and isinstance(old_cover, dict)
                and str(old_cover.get("source") or "") in ("upload", "manual")
                and old_cover.get("path")
                and Path(str(old_cover.get("path") or "")).is_file()
            ):
                return dict(old_cover)
            info = cover_core.grab_frame(
                self._ffmpeg,
                self._source_file(project_id),
                candidate,
                project.get("root_dir") or "",
                at_ms=at_ms,
            )
            info["source"] = "frame"
            return info
        except WBError as exc:
            if log:
                log(f"封面没抽出来：{exc.message}")
            return {}
        except Exception as exc:  # noqa: BLE001 - 抽帧/探测都可能抛
            if log:
                log(f"封面没抽出来：{type(exc).__name__}")
            return {}

    def clip_copy_save(
        self,
        candidate_id: str = "",
        title: str = "",
        description: str = "",
        tags: list[str] | None = None,
    ) -> dict[str, Any]:
        candidate = self._candidate_or_404(candidate_id)
        copy = dict(candidate.get("copy") or {})
        copy["title"] = copywriter.cut(title, copywriter.TITLE_MAX)
        copy["description"] = copywriter.cut(description, copywriter.DESC_MAX)
        copy["tags"] = copywriter.normalize_tags(tags)
        copy["edited"] = True
        problems: list[str] = []
        if len(copy["title"]) < 4:
            problems.append("标题太短，发布前再写具体一点")
        if len(copy["tags"]) < copywriter.TAGS_MIN:
            problems.append(f"标签只有 {len(copy['tags'])} 个，至少 {copywriter.TAGS_MIN} 个")
        self.repo.candidate_update(candidate_id, copy=copy)
        self.events.emit_now(
            "clip.updated",
            {
                "project_id": candidate.get("project_id"),
                "candidate_id": candidate_id,
                "reason": "copy",
            },
        )
        return {"candidate_id": candidate_id, "copy": copy, "problems": problems}

    def clip_cover(self, candidate_id: str = "", at_ms: int = -1) -> dict[str, Any]:
        candidate = self._candidate_or_404(candidate_id)
        info = self._grab_cover(candidate, at_ms=None if at_ms < 0 else int(at_ms))
        if not info:
            raise WBError("PROCESS_FAILED", "封面没抽出来，检查源视频是否还在")
        copy = dict(candidate.get("copy") or {})
        copy["cover"] = info
        self.repo.candidate_update(candidate_id, copy=copy)
        self.events.emit_now(
            "clip.updated",
            {
                "project_id": candidate.get("project_id"),
                "candidate_id": candidate_id,
                "reason": "cover",
            },
        )
        return {"candidate_id": candidate_id, "cover": info, "copy": copy}

    def clip_cover_frames(self, candidate_id: str = "", count: int = 4) -> dict[str, Any]:
        candidate = self._candidate_or_404(candidate_id)
        project = self.repo.project_get(str(candidate.get("project_id") or ""))
        if not project:
            raise WBError("NOT_FOUND", "找不到这个项目")
        out = cover_core.frames_for(
            self._ffmpeg,
            self._source_file(str(candidate.get("project_id") or "")),
            candidate,
            project.get("root_dir") or "",
            count=max(2, min(8, int(count or 4))),
        )
        if not out["frames"]:
            raise WBError("PROCESS_FAILED", "一帧都没抽出来，检查源视频是否还在")
        keep_paths = [
            str(frame.get("path") or "")
            for frame in out["frames"]
            if isinstance(frame, dict) and frame.get("path")
        ]
        current_cover = (candidate.get("copy") or {}).get("cover")
        if isinstance(current_cover, dict) and current_cover.get("path"):
            keep_paths.append(str(current_cover["path"]))
        for stale in cover_core.frames_to_cleanup(
            str(project.get("root_dir") or ""), keep_paths
        ):
            try:
                Path(stale).unlink(missing_ok=True)
            except OSError:
                pass
        return {"candidate_id": candidate_id, **out}

    def clip_cover_upload(self, candidate_id: str = "", path: str = "") -> dict[str, Any]:
        candidate = self._candidate_or_404(candidate_id)
        project = self.repo.project_get(str(candidate.get("project_id") or ""))
        if not project:
            raise WBError("NOT_FOUND", "找不到这个项目")
        dest = cover_core.cover_path(project.get("root_dir") or "", candidate_id)
        cover_core.copy_image(path, dest)
        info = {
            "path": str(dest),
            "at_ms": -1,
            "bytes": dest.stat().st_size,
            "source": "upload",
        }
        copy = dict(candidate.get("copy") or {})
        copy["cover"] = info
        self.repo.candidate_update(candidate_id, copy=copy)
        self.events.emit_now(
            "clip.updated",
            {
                "project_id": candidate.get("project_id"),
                "candidate_id": candidate_id,
                "reason": "cover",
            },
        )
        return {"candidate_id": candidate_id, "cover": info, "copy": copy}

    def _clip_export_inputs(
        self,
        project_id: str,
        candidate: dict[str, Any],
        *,
        mode: str = "precise",
        subtitle_mode: str = "none",
        aspect: str = "16x9",
        vertical_mode: str = "",
        output_name: str = "",
        out_dir: str = "",
        reserve: bool = True,
    ) -> dict[str, Any]:
        """导出一段要准备的东西：源文件、字幕、输出路径、文件名。"""
        project = self.repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "找不到这个项目")
        sources = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"]
        if not sources:
            raise WBError("CONFLICT", "这个项目还没有源视频，先下载或导入再导出")
        root = Path(str(project["root_dir"]))
        custom_out_dir = ""
        if str(out_dir or "").strip():
            target_dir = self._resolve_manual_out_dir(out_dir)
            custom_out_dir = os.path.normcase(str(target_dir))
        else:
            target_dir = root / "export"
            target_dir.mkdir(parents=True, exist_ok=True)
        suffix = exporter.mode_suffix(mode, subtitle_mode)
        if aspect == "9x16":
            # 竖屏要看得出是哪种出法：居中/模糊/跟随三选一，事后从文件名能认出来
            suffix += "-" + (vertical_mode or "center")
        try:
            name = exporter.clip_filename(
                project_title=project.get("title"),
                candidate_title=candidate.get("title"),
                start_ms=int(candidate["start_ms"]),
                end_ms=int(candidate["end_ms"]),
                aspect=aspect,
                suffix=suffix,
                output_name=output_name,
                out_dir=target_dir,
            )
        except ValueError as exc:
            raise WBError("VALIDATION", str(exc)) from exc
        # 同参数再导一次不覆盖：文件名已经带上模式，重名就加 " (2)"
        return {
            "project": project,
            "source": str(sources[0]["path"]),
            "output": str(
                self._reserve_export_output(target_dir, name)
                if reserve
                else unique_path(target_dir / name)
            ),
            "dir": str(target_dir),
            "custom_out_dir": custom_out_dir,
        }

    @staticmethod
    def _export_path_key(path: str) -> str:
        return os.path.normcase(os.path.abspath(str(path or "")))

    def _reserve_export_output(self, target_dir: Path, name: str) -> Path:
        """进程内预留导出目标路径：即使文件尚未落盘，并发任务也不会撞同一 output。"""
        base = unique_path(target_dir / name)
        chosen = base
        index = 2
        with self._export_output_lock:
            while self._export_path_key(str(chosen)) in self._export_reserved_outputs:
                chosen = base.with_name(f"{base.stem} ({index}){base.suffix}")
                index += 1
            self._export_reserved_outputs.add(self._export_path_key(str(chosen)))
        return chosen

    def _release_export_output(self, output: str) -> None:
        if not str(output or "").strip():
            return
        with self._export_output_lock:
            self._export_reserved_outputs.discard(self._export_path_key(output))

    def _on_job_finished_release_outputs(self, _job_id: str, job: dict[str, Any]) -> None:
        if str((job or {}).get("type") or "") != "clip.export":
            return
        payload = (job or {}).get("payload")
        if isinstance(payload, dict):
            self._release_export_output(str(payload.get("output") or ""))

    def _clip_style_ass(
        self,
        project_id: str,
        style_id: str,
        *,
        height: int = 0,
        start_ms: int = 0,
        end_ms: int = 0,
        ranges: list[dict[str, Any]] | None = None,
        crossfade_ms: int = 0,
        width: int = 0,
        strip_punctuation: bool = False,
        candidate_id: str = "",
    ) -> str:
        """按指定样式把当前字幕重写成一份 ASS，返回路径。

        高度按导出目标给（竖屏 1920、横屏跟源）；探不到就按 720 基准走——
        字号缩放错了只是大小不合适，比"没有字幕"好得多。

        `width` 是**成片真实宽度**，竖屏必须给（1080）。不给的话 PlayResX 会按
        16:9 参考画幅从高度反推成 3413，折行按这个假宽度算就折得太晚，字幕照样
        横向溢出画面——竖屏的字幕宽度问题在折行上线后才会暴露成「没折」。

        `start_ms/end_ms` 是**切片在源视频里的窗口**。烧字幕时 `-ss` 只作用于视频
        输入，成片时间轴从 0 开始；ASS 里还写着源时间（比如 3000 秒），libass 一条
        都匹配不上——任务显示"烧字幕"成功，画面上却一行字都没有。所以切片段要裁出
        窗口并平移回 0，文件名带起点，不同切片互不覆盖。
        """
        project = self.repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "找不到这个项目")
        row = self.repo.transcript_get(project_id) or {}
        items = subtitles.normalize(row.get("segments") or [])
        if not items:
            raise WBError("CONFLICT", "这个项目还没有字幕，先转录再导出")
        want = int(height or 0)
        if want <= 0:
            sources = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"]
            if sources:
                try:
                    want = int(self._ffmpeg.probe(str(sources[0]["path"])).height or 0)
                except WBError:
                    want = 0
            want = want or styles_core.REF_HEIGHT["landscape"]
        shift_ms = int(start_ms or 0)
        norm_ranges = clip_ranges.normalize_ranges(ranges or [])
        multi_range = len(norm_ranges) > 1
        if multi_range:
            items = clip_ranges.remap_segments_for_ranges(
                items, norm_ranges, crossfade_ms=int(crossfade_ms or 0)
            )
            if not items:
                raise WBError("CONFLICT", "多段切片范围内没有字幕，换切点或去掉烧字幕")
        elif shift_ms > 0:
            items = subtitles.window(items, shift_ms, int(end_ms or 0))
            if not items:
                raise WBError("CONFLICT", "这个切片的时间窗内没有字幕，换切点或去掉烧字幕")
        # 与整片导出同一个入口：显式 style_id > 项目覆盖 > 全局 > 内置
        style, _scope = self.effective_style(project_id=project_id, style_id=style_id)
        style, _warnings = styles_core.validate(style)
        # 横竖画幅错配时对齐参考方向，避免横屏预设导 9:16 被放大 1.78× 爆框。
        adapted = styles_core.adapt_style_for_canvas(style, width=width, height=want)
        vlayout = clip_refine.read_visual_layout(str(project.get("root_dir") or ""))
        layout_fresh = False
        if vlayout:
            sources = [
                a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"
            ]
            fingerprint = None
            if sources:
                try:
                    fingerprint = clip_refine._source_fingerprint(str(sources[0]["path"]))
                except OSError:
                    fingerprint = None
            stored_fp = vlayout.get("source_fingerprint")
            layout_fresh = (
                True
                if stored_fp is None
                else bool(fingerprint and stored_fp == fingerprint)
            )
        if (
            vlayout
            and layout_fresh
            and vlayout.get("has_bottom_hardsub") is True
            and isinstance(vlayout.get("safe_subtitle_margin_v"), int)
        ):
            safe_v = int(vlayout["safe_subtitle_margin_v"])
            adapted = copy.deepcopy(adapted)
            for face_key in ("primary", "secondary"):
                face = adapted.get(face_key)
                if isinstance(face, dict) and int(face.get("alignment") or 2) in (1, 2, 3):
                    if int(face.get("margin_v") or 0) < safe_v:
                        face["margin_v"] = safe_v
            rnd_cfg = adapted.get("rounded")
            if isinstance(rnd_cfg, dict) and int(rnd_cfg.get("margin_bottom") or 0) < safe_v:
                rnd_cfg["margin_bottom"] = safe_v
        body = subtitles.format_ass(
            items,
            style=fonts_mod.resolve_style_fonts(adapted),
            height=want,
            width=width,
            strip_punctuation=bool(strip_punctuation),
        )
        # 文件名同时携带样式、候选、窗口、画幅与去标点标记，避免同起点或跨画幅互盖。
        punct_tag = ".nopunct" if strip_punctuation else ""
        safe_style = re.sub(r"[^A-Za-z0-9_.-]+", "_", str(style.get("id") or style_id or "default"))
        cand_token = (
            re.sub(r"[^A-Za-z0-9_.-]+", "_", str(candidate_id or "")).strip("._")[:80] or "nocand"
        )
        canvas_width = int(width or round(want * 16 / 9))
        if multi_range:
            range_token = f"{clip_ranges.ranges_hash(norm_ranges)}_{int(crossfade_ms or 0)}ms"
        else:
            range_token = f"{int(start_ms or 0)}-{int(end_ms or 0)}"
        shift_tag = f"@{shift_ms}ms" if shift_ms else ""
        name = (
            f"subtitle.{safe_style}.{cand_token}.{range_token}."
            f"{canvas_width}x{want}{shift_tag}{punct_tag}.ass"
        )
        target = Path(str(project["root_dir"])) / "export" / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(body, encoding="utf-8")
        return str(target)

    def clip_export(
        self,
        project_id: str = "",
        candidate_id: str = "",
        mode: str = "precise",
        subtitle_mode: str = "none",
        aspect: str = "16x9",
        vertical_mode: str = "center",
        crop_x: float = 0.5,
        style_id: str = "",
        bgm: str = "",
        bgm_volume: float = -1,
        bgm_duck: bool | None = None,
        fade_ms: int = -1,
        hud_enabled: bool = False,
        hud_mode: str = "chapter_card",
        hud_style: str = "dark",
        hud_position: str = "top_left",
        hud_duration_sec: float = 5.0,
        loudnorm: bool = False,
        write_chapters: bool = False,
        strip_punctuation: bool = False,
        output_name: str = "",
        out_dir: str = "",
    ) -> dict[str, Any]:
        candidate = self.repo.candidate_get(candidate_id)
        if not candidate:
            raise WBError("NOT_FOUND", "找不到这个候选", msg_code="err.CLIP_CANDIDATE_NOT_FOUND")
        if project_id and str(candidate["project_id"]) != project_id:
            raise WBError(
                "VALIDATION", "候选不属于这个项目", msg_code="err.CLIP_CANDIDATE_MISMATCH"
            )
        payload = self._clip_export_plan(
            str(candidate["project_id"]),
            candidate,
            mode=mode,
            subtitle_mode=subtitle_mode,
            aspect=aspect,
            vertical_mode=vertical_mode,
            crop_x=crop_x,
            style_id=style_id,
            bgm=bgm,
            bgm_volume=bgm_volume,
            bgm_duck=bgm_duck,
            fade_ms=fade_ms,
            hud_enabled=hud_enabled,
            hud_mode=hud_mode,
            hud_style=hud_style,
            hud_position=hud_position,
            hud_duration_sec=hud_duration_sec,
            loudnorm=loudnorm,
            write_chapters=write_chapters,
            strip_punctuation=strip_punctuation,
            output_name=output_name,
            out_dir=out_dir,
        )
        try:
            job = self.jobs.submit("clip.export", str(candidate["project_id"]), payload)
        except Exception:
            self._release_export_output(str(payload.get("output") or ""))
            raise
        return {"job": job}

    def _clip_export_plan(
        self, project_id: str, candidate: dict[str, Any], **kwargs: Any
    ) -> dict[str, Any]:
        """带路径预留回收的导出计划入口：规划失败释放已预留但未提交的 output。"""
        reserved_paths: list[str] = []
        try:
            return self._clip_export_plan_impl(
                project_id, candidate, _reservation_sink=reserved_paths, **kwargs
            )
        except Exception:
            for output in reserved_paths:
                self._release_export_output(output)
            raise

    def _clip_export_plan_impl(
        self,
        project_id: str,
        candidate: dict[str, Any],
        *,
        mode: str = "precise",
        subtitle_mode: str = "none",
        aspect: str = "16x9",
        vertical_mode: str = "center",
        crop_x: float = 0.5,
        style_id: str = "",
        batch_id: str = "",
        bgm: str = "",
        bgm_volume: float = -1,
        bgm_duck: bool | None = None,
        fade_ms: int = -1,
        hud_enabled: bool = False,
        hud_mode: str = "chapter_card",
        hud_style: str = "dark",
        hud_position: str = "top_left",
        hud_duration_sec: float = 5.0,
        loudnorm: bool = False,
        write_chapters: bool = False,
        strip_punctuation: bool = False,
        output_name: str = "",
        out_dir: str = "",
        _reservation_sink: list[str] | None = None,
    ) -> dict[str, Any]:
        """一段切片的导出计划（= 一个 ``clip.export`` 任务的 payload）。

        单条导出与批量导出走同一份，避免"批量那个忘了校验某个模式"这类分叉——
        计划错了，两个入口一起错，测试也只测一处。
        """
        if mode not in exporter.EXPORT_MODES:
            raise WBError("VALIDATION", "导出模式只能是 precise / fast")
        if subtitle_mode not in exporter.SUBTITLE_MODES:
            raise WBError("VALIDATION", "字幕处理只能是 none / hard / soft")
        try:
            # 用户写 9:16、界面写 9x16，两种都得认；往下只走规范值，
            # 文件名、数据库、ffmpeg 分支才不会再出现两套写法。
            aspect = exporter.normalize_aspect(aspect)
        except ValueError as exc:
            raise WBError("VALIDATION", str(exc)) from exc
        if vertical_mode not in reframe.VERTICAL_MODES:
            raise WBError("VALIDATION", "竖屏模式只能是 center / blur / follow")
        ranges = clip_ranges.normalize_ranges(
            candidate.get("ranges")
            or [
                {
                    "start_ms": int(candidate["start_ms"]),
                    "end_ms": int(candidate["end_ms"]),
                }
            ]
        )
        if not ranges:
            raise WBError("VALIDATION", "候选没有有效的导出区间")
        multi_range = len(ranges) > 1
        # ---- Q8 前置校验
        #
        # HUD 要叠滤镜、loudnorm 要重采样、章节要重封装容器——三样都不是 `-c copy`
        # 能做的。这里**静默升级到 precise** 而不是报错：用户勾了「加章节卡」却因为
        # 忘了改模式而被拒，是纯粹的坏体验；而 fast 模式的语义本来就是「能快就快」，
        # 快不了就老实重编码。
        if hud_enabled or loudnorm or write_chapters:
            mode = "precise"
        if hud_enabled:
            from video_workbench.core import hud_overlay

            if hud_mode not in hud_overlay.HUD_MODES:
                raise WBError("VALIDATION", "章节卡模式只能是 " + " / ".join(hud_overlay.HUD_MODES))
            if hud_style not in hud_overlay.HUD_STYLES:
                raise WBError(
                    "VALIDATION", "章节卡样式只能是 " + " / ".join(hud_overlay.HUD_STYLES)
                )
            if hud_position not in hud_overlay.HUD_POSITIONS:
                raise WBError(
                    "VALIDATION", "章节卡位置只能是 " + " / ".join(hud_overlay.HUD_POSITIONS)
                )
        # 章节卡只能挂在**章节**上：高光/自定义主题没有章节语义，硬给它们
        # 生成卡片只会得到一张写着标题的空白片头。
        if hud_enabled and str(candidate.get("kind")) != "segment":
            raise WBError(
                "VALIDATION",
                "只有章节（segment）能加章节卡，高光和自定义主题没有章节结构",
                msg_code="err.CLIP_HUD_KIND_UNSUPPORTED",
            )
        if multi_range and mode == "fast":
            raise WBError("VALIDATION", "多段拼接导出仅支持精确重编码模式")
        planned = self._clip_export_inputs(
            project_id,
            candidate,
            mode=mode,
            subtitle_mode=subtitle_mode,
            aspect=aspect,
            vertical_mode=vertical_mode,
            output_name=output_name,
            out_dir=out_dir,
        )
        if _reservation_sink is not None:
            _reservation_sink.append(str(planned.get("output") or ""))
        if self._ffmpeg.ffmpeg is None:
            raise WBError(
                "DEPENDENCY_MISSING", "缺少 ffmpeg，导出需要它", msg_code="err.FFMPEG_REQUIRED"
            )

        # P6-03：BGM 必须是真文件；路径不存在直接报错，不要等 ffmpeg 跑到一半才炸
        audio_path = str(bgm or "").strip()
        if audio_path:
            candidate_path = Path(audio_path).expanduser()
            if not candidate_path.is_file():
                raise WBError("NOT_FOUND", "找不到这个背景音乐文件", audio_path)
            audio_path = str(candidate_path.resolve())
        effective_ms = max(1, clip_ranges.effective_duration_ms(ranges))
        ranges_hash = clip_ranges.ranges_hash(ranges)
        seam_crossfade_ms = self._multirange_seam_ms(str(planned["source"]), ranges)

        # 有效样式只解析一次：硬字幕用它现生成 ASS，payload 里存快照 + 指纹。
        # 快照是「这个任务按哪一版样式烧的」的唯一凭据——之后再改样式，
        # 这一版成片不受影响。
        if subtitle_mode != "none":
            style_snapshot, style_digest = self._style_digest(project_id, style_id)
        else:
            style_snapshot, style_digest = {}, ""
        subtitle = ""
        if subtitle_mode != "none":
            subs = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "subtitle"]
            if subtitle_mode == "hard":
                # 硬烧一律**现生成 ASS**：样式（字号/描边/位置）要跟着设置走，
                # 拿上次导出的 subtitle.ass 凑数会烧出旧样式；而且 libass 读不了
                # srt/vtt——直接喂 ass= 报 "Could not create a libass track"。
                # 没有转录但有字幕文件的（导入视频 + 外部 srt）退化成原始文件，
                # 由 ffmpeg 的 subtitles= 滤镜处理。
                try:
                    subtitle = self._clip_style_ass(
                        project_id,
                        style_id,
                        height=1920 if aspect == "9x16" else 0,
                        # 竖屏成片是 1080×1920：宽度必须一起给，否则折行按 16:9
                        # 反推出的 3413 算，字幕在竖屏上根本不会折。
                        width=reframe.WIDTH if aspect == "9x16" else 0,
                        start_ms=int(candidate["start_ms"]),
                        end_ms=int(candidate["end_ms"]),
                        ranges=ranges if multi_range else None,
                        crossfade_ms=seam_crossfade_ms,
                        strip_punctuation=bool(strip_punctuation),
                        candidate_id=str(candidate.get("id") or ""),
                    )
                except WBError:
                    if multi_range:
                        raise
                    picks = [
                        a for a in subs if str(a.get("path", "")).lower().endswith((".ass", ".ssa"))
                    ] or subs
                    subtitle = str(picks[0]["path"]) if picks else ""
                if not subtitle:
                    raise WBError("CONFLICT", "这个项目还没有字幕，先转录或导出字幕再烧录")
            elif multi_range:
                # 多段软字幕必须基于转录句按累计拼接时长重映射，不能直接拿源片全片 SRT
                items = clip_ranges.remap_segments_for_ranges(
                    subtitles.normalize(
                        list((self.repo.transcript_get(project_id) or {}).get("segments") or [])
                    ),
                    ranges,
                    crossfade_ms=seam_crossfade_ms,
                )
                if not items:
                    raise WBError("CONFLICT", "多段切片范围内没有字幕，先转录或去掉软字幕")
                if strip_punctuation:
                    items = [
                        {
                            **seg,
                            "text": subtitles.strip_trailing_punctuation(
                                str(seg.get("text") or "")
                            ),
                        }
                        for seg in items
                    ]
                punct_tag = ".nopunct" if strip_punctuation else ""
                cand_token = (
                    re.sub(r"[^A-Za-z0-9_.-]+", "_", str(candidate.get("id") or "")).strip("._")[
                        :80
                    ]
                    or "nocand"
                )
                project = self.repo.project_get(project_id) or {}
                target = (
                    Path(str(project.get("root_dir") or ""))
                    / "export"
                    / (
                        f"subtitle.soft.{cand_token}.{ranges_hash}_{seam_crossfade_ms}ms{punct_tag}.srt"
                    )
                )
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(format_srt(items), encoding="utf-8")
                subtitle = str(target)
            else:
                # 软字幕优先 SRT（mov_text 不认 ASS 样式）
                picks = [a for a in subs if str(a.get("path", "")).lower().endswith(".srt")]
                picks = picks or subs
                if picks and not strip_punctuation:
                    subtitle = str(picks[0]["path"])
                else:
                    # 和硬字幕一样，能从转录正文现写一份。导入视频 + 自己补转录的
                    # 项目磁盘上从来没有 srt，这里再要用户"先导出字幕"就多余了。
                    # 单段软字幕由 exporter.build_args 统一加 -itsoffset {-start/1000}，
                    # 这里必须保持源视频时间轴（仅过滤与 [start_ms, end_ms] 有交集的段并夹紧，
                    # 不减 start_ms），避免被双重前移导致软字幕全部消失。
                    win_start = int(candidate["start_ms"])
                    win_end = int(candidate["end_ms"])
                    raw_items = subtitles.normalize(
                        list((self.repo.transcript_get(project_id) or {}).get("segments") or [])
                    )
                    items = []
                    for seg in raw_items:
                        seg_s = int(seg["start_ms"])
                        seg_e = int(seg["end_ms"])
                        if seg_e <= win_start or seg_s >= win_end:
                            continue
                        clamped_s = max(seg_s, win_start)
                        clamped_e = min(seg_e, win_end)
                        if clamped_e <= clamped_s:
                            continue
                        items.append({**seg, "start_ms": clamped_s, "end_ms": clamped_e})
                    if not items:
                        if picks:
                            subtitle = str(picks[0]["path"])
                        else:
                            raise WBError(
                                "CONFLICT", "这个项目还没有字幕，先转录或导出字幕再挂软字幕"
                            )
                    else:
                        if strip_punctuation:
                            items = [
                                {
                                    **seg,
                                    "text": subtitles.strip_trailing_punctuation(
                                        str(seg.get("text") or "")
                                    ),
                                }
                                for seg in items
                            ]
                        punct_tag = ".nopunct" if strip_punctuation else ""
                        cand_token = (
                            re.sub(r"[^A-Za-z0-9_.-]+", "_", str(candidate.get("id") or "")).strip(
                                "._"
                            )[:80]
                            or "nocand"
                        )
                        project = self.repo.project_get(project_id) or {}
                        target = (
                            Path(str(project.get("root_dir") or ""))
                            / "export"
                            / (
                                f"subtitle.{cand_token}@{int(candidate['start_ms'])}ms-"
                                f"{int(candidate['end_ms'])}ms{punct_tag}.srt"
                            )
                        )
                        target.parent.mkdir(parents=True, exist_ok=True)
                        target.write_text(format_srt(items), encoding="utf-8")
                        subtitle = str(target)

        # ---- Q8：章节卡 + 章节元数据
        #
        # 卡片的**图片在这一步就渲好**，不进 job：渲染是纯 CPU、几百毫秒，放在
        # 计划阶段能立刻把「素材不足/字体缺失」这类错误变成同步报错；而且 PNG 落
        # 在 cache 目录里，job 重试时不必重画（重画会得到不同字节，diff 无意义）。
        hud_events: list[dict[str, Any]] = []
        chapters_meta = ""
        chapter_rows: list[dict[str, Any]] = []
        if hud_enabled or write_chapters:
            chapter_rows = self._clip_chapter_slots(
                project_id,
                candidate,
                ranges=ranges,
                crossfade_ms=seam_crossfade_ms,
                prefer_children=True,
            )
        if hud_enabled:
            if not chapter_rows:
                raise WBError(
                    "CONFLICT",
                    "这一节下面还没有分节，加不了章节卡；先跑分章或手动拆节",
                    msg_code="err.CLIP_HUD_NO_CHAPTERS",
                )
            # aspect 与 source 必须传进去：卡片是按成片画幅渲染的，漏传 aspect
            # 会让 9:16 用 1920×1080 的尺寸和坐标（卡片小一半、位置全错）；
            # 漏传 source 会让 1280×720 的源片按 1920 算 top_right 的 x，卡片飞出画面。
            hud_events = self._clip_hud_events(
                project_id,
                candidate,
                ranges=ranges,
                crossfade_ms=seam_crossfade_ms,
                hud_mode=hud_mode,
                hud_style=hud_style,
                hud_position=hud_position,
                duration_sec=hud_duration_sec,
                aspect=aspect,
                source=str(planned["source"]),
            )
        if write_chapters:
            chapters_meta = self._clip_chapters_meta(
                project_id,
                str(candidate["id"]),
                chapter_rows,
                total_ms=effective_ms,
            )

        payload = {
            "project_id": project_id,
            "candidate_id": str(candidate["id"]),
            "source": planned["source"],
            "output": planned["output"],
            "start_ms": int(candidate["start_ms"]),
            "end_ms": int(candidate["end_ms"]),
            "ranges": [
                {"start_ms": int(row["start_ms"]), "end_ms": int(row["end_ms"])} for row in ranges
            ],
            "ranges_hash": ranges_hash,
            "effective_ms": effective_ms,
            "seam_crossfade_ms": seam_crossfade_ms,
            "mode": mode,
            "subtitle": subtitle,
            "subtitle_mode": subtitle_mode,
            "aspect": aspect,
            "vertical_mode": vertical_mode,
            "crop_x": reframe.clamp_x(crop_x),
            "style_id": style_id,
            "style_snapshot": style_snapshot,
            "style_hash": style_digest,
            "bgm": audio_path,
            "bgm_volume": audio_mix.clamp_volume(
                bgm_volume if bgm_volume >= 0 else self.cfg.clip.bgm_volume
            ),
            "bgm_duck": bool(self.cfg.clip.bgm_duck if bgm_duck is None else bgm_duck),
            "fade_ms": audio_mix.clamp_fade_ms(
                effective_ms, fade_ms if fade_ms >= 0 else self.cfg.clip.fade_ms
            ),
            "hud_events": hud_events,
            "hud_mode": hud_mode if hud_enabled else "",
            "hud_duration_sec": float(hud_duration_sec or 5.0),
            "hud_style": hud_style,
            "hud_position": hud_position,
            "loudnorm": bool(loudnorm),
            "chapters_meta": chapters_meta,
            "chapter_rows": chapter_rows,
            "strip_punctuation": bool(strip_punctuation),
            "output_name": str(output_name or "").strip(),
            "out_dir": str(planned.get("custom_out_dir") or ""),
        }
        if batch_id:
            payload["batch_id"] = batch_id
        return payload

    @staticmethod
    def _export_signature(job: dict[str, Any]) -> tuple[str, ...]:
        """判断"这条候选已经用同样的参数导过了"要看的字段（唯一 owner）。

        接受任务行 {"payload": ...} 或直接传 payload dict。所有参与 skip_exported
        的调用方必须经这里计算，不另拼手算元组。
        """
        raw = job if isinstance(job, dict) else {}
        body = raw.get("payload") if isinstance(raw.get("payload"), dict) else raw
        hud_mode = str(body.get("hud_mode") or "")
        mode = str(body.get("mode") or "precise")
        if hud_mode or bool(body.get("loudnorm")) or bool(body.get("chapters_meta")):
            mode = "precise"
        raw_aspect = str(body.get("aspect") or "16x9")
        try:
            aspect = str(exporter.normalize_aspect(raw_aspect))
        except (ValueError, WBError):
            aspect = raw_aspect
        try:
            hud_duration = round(float(body.get("hud_duration_sec") or 5.0), 3)
        except (TypeError, ValueError):
            hud_duration = 5.0
        return (
            str(body.get("candidate_id") or ""),
            mode,
            str(body.get("subtitle_mode") or ""),
            aspect,
            str(body.get("vertical_mode") or ""),
            str(body.get("bgm") or ""),
            str(int(body.get("fade_ms") or 0)),
            str(body.get("style_hash") or ""),
            str(body.get("ranges_hash") or ""),
            str(int(body.get("seam_crossfade_ms") or 0)),
            hud_mode,
            str(body.get("hud_style") or ""),
            str(body.get("hud_position") or ""),
            str(bool(body.get("loudnorm"))),
            str(bool(body.get("chapters_meta"))),
            str(bool(body.get("strip_punctuation"))),
            str(body.get("out_dir") or ""),
            str(round(reframe.clamp_x(body.get("crop_x")), 4)),
            str(round(float(audio_mix.clamp_volume(body.get("bgm_volume"))), 4)),
            str(bool(body.get("bgm_duck"))),
            str(hud_duration),
        )

    def _export_estimate(self, project_id: str, candidates: list[dict[str, Any]]) -> int:
        """粗估这批导出要写多少字节：源文件大小 × 时长占比 × 1.2。

        估不准是常态（crf 模式体积取决于画面复杂度），宁可略高——磁盘守卫是**拒绝**
        而不是警告，估低了会在导出中途写满盘，那才是真事故。
        """
        sources = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"]
        if not sources:
            return 0
        source = sources[0]
        size = int(source.get("bytes") or 0)
        try:
            total = int(self._ffmpeg.probe(str(source.get("path"))).duration_ms or 0)
        except WBError:
            total = 0
        if size <= 0 or total <= 0:
            return 0
        spans = []
        for candidate in candidates:
            ranges = clip_ranges.normalize_ranges(
                candidate.get("ranges")
                or [
                    {
                        "start_ms": int(candidate.get("start_ms") or 0),
                        "end_ms": int(candidate.get("end_ms") or 0),
                    }
                ]
            )
            spans.append(clip_ranges.effective_duration_ms(ranges))
        span = sum(spans)
        return int(size * span / total * 1.2) + 1_000_000

    def clip_export_batch(
        self,
        project_id: str = "",
        candidate_ids: list[str] | None = None,
        mode: str = "precise",
        subtitle_mode: str = "none",
        aspect: str = "16x9",
        vertical_mode: str = "center",
        crop_x: float = 0.5,
        style_id: str = "",
        skip_exported: bool = False,
        bgm: str = "",
        bgm_volume: float = -1,
        bgm_duck: bool | None = None,
        fade_ms: int = -1,
        hud_enabled: bool = False,
        hud_mode: str = "chapter_card",
        hud_style: str = "dark",
        hud_position: str = "top_left",
        hud_duration_sec: float = 5.0,
        loudnorm: bool = False,
        write_chapters: bool = False,
        strip_punctuation: bool = False,
        out_dir: str = "",
    ) -> dict[str, Any]:
        """多选切片一起导出：每条一个 ``clip.export`` 任务，共用同一个 ``batch_id``。

        并发靠 ``clip.export`` 的信号量（2），这里不排第二层队；一条失败不影响其他，
        界面按行重试。
        """
        project = self.repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "找不到这个项目")
        custom_dir_path = (
            self._resolve_manual_out_dir(out_dir) if str(out_dir or "").strip() else None
        )
        ids: list[str] = []
        for raw in candidate_ids or []:
            text = str(raw or "").strip()
            if text and text not in ids:
                ids.append(text)
        if not ids:
            raise WBError("VALIDATION", "先勾几条切片再批量导出")

        done_sigs: set[tuple[str, ...]] = set()
        if skip_exported:
            try:
                exported = self.repo.job_list(limit=500, project_id=project_id)
            except RepoClosed:
                raise exit_conflict_error() from None
            for job in exported:
                if job.get("type") != "clip.export" or job.get("status") != "succeeded":
                    continue
                path = str((job.get("result") or {}).get("path") or "")
                if path and Path(path).is_file():
                    done_sigs.add(self._export_signature(job))

        def _plan_for(
            candidate: dict[str, Any], batch_id_value: str = ""
        ) -> dict[str, Any]:
            return self._clip_export_plan(
                project_id,
                candidate,
                mode=mode,
                subtitle_mode=subtitle_mode,
                aspect=aspect,
                vertical_mode=vertical_mode,
                crop_x=crop_x,
                style_id=style_id,
                batch_id=batch_id_value,
                bgm=bgm,
                bgm_volume=bgm_volume,
                bgm_duck=bgm_duck,
                fade_ms=fade_ms,
                hud_enabled=hud_enabled,
                hud_mode=hud_mode,
                hud_style=hud_style,
                hud_position=hud_position,
                hud_duration_sec=hud_duration_sec,
                loudnorm=loudnorm,
                write_chapters=write_chapters,
                strip_punctuation=strip_punctuation,
                out_dir=out_dir,
            )

        picked: list[dict[str, Any]] = []
        skipped: list[dict[str, Any]] = []
        preview_plans: dict[str, dict[str, Any]] = {}
        for candidate_id in ids:
            candidate = self.repo.candidate_get(candidate_id)
            if not candidate:
                skipped.append({"candidate_id": candidate_id, "reason": "候选不存在"})
                continue
            if str(candidate["project_id"]) != project_id:
                skipped.append({"candidate_id": candidate_id, "reason": "候选不属于这个项目"})
                continue
            preview: dict[str, Any] | None = None
            if done_sigs:
                preview = _plan_for(candidate)
                sig = self._export_signature(preview)
                if sig in done_sigs:
                    self._release_export_output(str(preview.get("output") or ""))
                    skipped.append(
                        {"candidate_id": candidate_id, "reason": "这条已经导出过（同参数）"}
                    )
                    continue
            if preview is not None:
                preview_plans[str(candidate["id"])] = preview
            picked.append(candidate)
        if not picked:
            return {
                "batch_id": "",
                "jobs": [],
                "skipped": skipped,
                "submitted": 0,
                "estimate_bytes": 0,
            }

        target_dir = (
            custom_dir_path
            if custom_dir_path is not None
            else Path(str(project["root_dir"])) / "export"
        )
        # 磁盘守卫（方案书 §6.9）：2 倍预估 + 2GB，不够就不开工（查实际目标目录所在盘）
        estimate = self._export_estimate(project_id, picked)
        need = estimate * 2 + 2 * 1024**3 if estimate else 2 * 1024**3
        ensure_free_space(target_dir, need)

        payloads: list[dict[str, Any]] = []
        batch_id = new_id("batch")
        for candidate in picked:
            cached_plan = preview_plans.pop(str(candidate["id"]), None)
            if cached_plan is not None:
                payloads.append({**cached_plan, "batch_id": batch_id})
            else:
                payloads.append(_plan_for(candidate, batch_id))
        try:
            jobs = self.jobs.submit_batch(
                "clip.export", project_id, payloads, batch_id=batch_id
            )
        except Exception:
            for item in payloads:
                self._release_export_output(str(item.get("output") or ""))
            raise
        return {
            "batch_id": batch_id,
            "jobs": [
                {
                    "candidate_id": str(job.get("payload", {}).get("candidate_id") or ""),
                    "job_id": job.get("id"),
                    "name": Path(str(job.get("payload", {}).get("output") or "")).name,
                }
                for job in jobs
            ],
            "skipped": skipped,
            "submitted": len(jobs),
            "estimate_bytes": estimate,
        }

    def clip_exports(self, project_id: str = "") -> dict[str, Any]:
        """这个项目的导出队列：**任务状态** + 产出文件是否还在。

        队列状态只有任务知道（排队/导出中/完成/失败/取消），资产表只记得"哪条文件
        登记过"。两边合起来才是一行完整的「导出记录」：模式、切点偏移、时长都在
        任务结果里。
        """
        project = self.repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "找不到这个项目")
        assets = {
            str(a.get("path") or ""): a
            for a in self.repo.asset_list(project_id)
            if a.get("kind") == "export"
        }
        out = []
        try:
            export_jobs = self.repo.job_list(limit=200, project_id=project_id)
        except RepoClosed:
            raise exit_conflict_error() from None
        for job in export_jobs:
            if job.get("type") != "clip.export":
                continue
            result = job.get("result") or {}
            path = str(result.get("path") or "")
            asset = assets.get(path) or {}
            out.append(
                {
                    "job_id": job.get("id"),
                    "status": job.get("status"),
                    "candidate_id": str((job.get("payload") or {}).get("candidate_id") or ""),
                    "path": path,
                    "name": Path(path).name if path else "",
                    "bytes": int(result.get("bytes") or asset.get("bytes") or 0),
                    "duration_ms": int(result.get("duration_ms") or 0),
                    "expected_ms": int(result.get("expected_ms") or 0),
                    "offset_ms": int(result.get("offset_ms") or 0),
                    "mode": str(result.get("mode") or ""),
                    "subtitle_mode": str(result.get("subtitle_mode") or ""),
                    # 竖屏标记：队列里要能分清 16:9 和 9:16，别把竖屏当成原画幅
                    "aspect": str(
                        result.get("aspect") or (job.get("payload") or {}).get("aspect") or "16x9"
                    ),
                    "vertical_mode": str(
                        result.get("vertical_mode")
                        or (job.get("payload") or {}).get("vertical_mode")
                        or ""
                    ),
                    "note": str(result.get("note") or ""),
                    "error": str(job.get("error_message") or ""),
                    # 批量导出的一组任务共用一个 batch_id：界面据此显示"这批 3 条 · 2 成功 / 1 失败"
                    "batch_id": str((job.get("payload") or {}).get("batch_id") or ""),
                    "exists": bool(path) and Path(path).is_file(),
                    "created_at": job.get("created_at"),
                }
            )
        return {"exports": out}

    @staticmethod
    def _focus_window(
        focus: list[dict[str, Any]], cuts: list[int], start_ms: int, end_ms: int
    ) -> tuple[list[dict[str, Any]], list[int]]:
        """把全片 focus 轨迹裁到子段并平移到 0 起点；切点也一并平移。"""
        points: list[dict[str, Any]] = []
        before: dict[str, Any] | None = None
        for point in focus:
            try:
                at = int(point.get("t_ms") or 0)
            except (TypeError, ValueError):
                continue
            if at < start_ms:
                before = point
            elif at < end_ms:
                points.append({"t_ms": at - start_ms, "x": point.get("x")})
        if points and int(points[0].get("t_ms") or 0) > 0:
            anchor = before or points[0]
            points.insert(0, {"t_ms": 0, "x": anchor.get("x")})
        elif not points and before is not None:
            points.append({"t_ms": 0, "x": before.get("x")})
        shifted_cuts = [int(cut) - start_ms for cut in cuts if start_ms < int(cut) < end_ms]
        return points, shifted_cuts

    @staticmethod
    def _hud_overlay_events(payload: dict[str, Any]) -> list[Any]:
        """payload 里的 HUD 事件字典 → `hud_overlay.OverlayEvent`。

        导出计划阶段只写纯字典（payload 要能 JSON 落库），这里在 job 里还原成对象。
        图片路径在这一步已经存在——计划阶段就渲好了；文件不在了说明 cache 被清过，
        直接跳过那一张而不是让整条命令因为缺输入而失败。
        """
        rows = payload.get("hud_events") or []
        if not rows:
            return []
        from video_workbench.core import hud_overlay

        events: list[Any] = []
        for row in rows:
            path = str(row.get("image_path") or "")
            if not path or not Path(path).is_file():
                continue
            fade_in_ms = (
                int(row["fade_in_ms"])
                if row.get("fade_in_ms") is not None
                else hud_overlay.HUD_FADE_MS
            )
            fade_out_ms = (
                int(row["fade_out_ms"])
                if row.get("fade_out_ms") is not None
                else hud_overlay.HUD_FADE_MS
            )
            events.append(
                hud_overlay.OverlayEvent(
                    image_path=path,
                    x=int(row.get("x") or 0),
                    y=int(row.get("y") or 0),
                    start_ms=int(row.get("start_ms") or 0),
                    end_ms=int(row.get("end_ms") or 0),
                    fade_in_ms=max(0, fade_in_ms),
                    fade_out_ms=max(0, fade_out_ms),
                    layer=str(row.get("layer") or "hud"),
                )
            )
        return events

    def _run_multirange_export(
        self,
        ctx: JobContext,
        payload: dict[str, Any],
        *,
        ranges: list[dict[str, Any]],
        source: str,
        output: str,
        aspect: str,
        vertical_mode: str,
        crop_x: float,
        subtitle_mode: str,
        seam_ms: int,
        focus: list[dict[str, Any]],
        focus_cuts: list[int],
        src_crop: dict[str, int] | None,
    ) -> int:
        """Step A 逐段规范化 + Step B 拼接，临时目录无论成败都清干净。"""
        tmp_dir = Path(self.cfg.cache_root) / "tmp" / ctx.job_id
        tmp_dir.mkdir(parents=True, exist_ok=True)
        applied_seam = 0
        try:
            info = self._ffmpeg.probe(source)
            fps = float(info.fps or 0.0) or 30.0
            has_audio = bool(info.has_audio)
            applied_seam = seam_ms if (has_audio and seam_ms > 0 and len(ranges) > 1) else 0
            total = len(ranges)
            # Step A 开跑前先对 Step B 拼接命令做一次 0 秒前置熔断：
            # 若目标环境 Windows 命令行仍会超限（例如老旧 FFmpeg 既不支持 `-/filter_complex`
            # 也不支持 `-filter_complex_script`），立刻报错而不是白跑十几分钟切完所有子段再炸。
            if os.name == "nt":
                from video_workbench.infra.ffmpeg import (
                    WIN_CMDLINE_SAFE_LIMIT,
                    detect_filter_complex_file_flag,
                    estimate_cmdline_length,
                )

                ffmpeg_bin = self._ffmpeg.ffmpeg or "ffmpeg"
                can_externalize = bool(detect_filter_complex_file_flag(ffmpeg_bin))
                probe_seg_paths = [str(tmp_dir / f"seg_{idx:02d}.mp4") for idx in range(total)]
                probe_seg_durs = [
                    max(1, int(row["end_ms"]) - int(row["start_ms"])) for row in ranges
                ]
                probe_args = exporter.build_multirange_concat_args(
                    ffmpeg_bin,
                    seg_paths=probe_seg_paths,
                    seg_durations_ms=probe_seg_durs,
                    dest=output,
                    seam_crossfade_ms=applied_seam,
                    has_audio=has_audio,
                    subtitle=str(payload.get("subtitle") or ""),
                    subtitle_mode=subtitle_mode,
                    bgm=str(payload.get("bgm") or ""),
                    bgm_volume=float(payload.get("bgm_volume") or audio_mix.BGM_VOLUME),
                    bgm_duck=bool(payload.get("bgm_duck", True)),
                    fade_ms=int(payload.get("fade_ms") or 0),
                    hud_events=self._hud_overlay_events(payload),
                    loudnorm=bool(payload.get("loudnorm")),
                    chapters_meta=str(payload.get("chapters_meta") or ""),
                    fps=fps,
                    encoder=self._encoder_name(),
                )
                est_len = estimate_cmdline_length(
                    probe_args, externalize_filter_complex=can_externalize
                )
                if est_len > WIN_CMDLINE_SAFE_LIMIT:
                    raise WBError(
                        "VALIDATION",
                        f"拼接导出命令超出 Windows 长度上限（预估 {est_len} 字符），已提前终止以避免耗时白跑",
                        f"segments={total}, externalize={can_externalize}",
                    )
            segment_paths: list[str] = []
            segment_durations: list[int] = []
            for index, row in enumerate(ranges):
                ctx.check_cancel()
                seg_start = int(row["start_ms"])
                seg_end = int(row["end_ms"])
                span = max(1, seg_end - seg_start)
                seg_path = tmp_dir / f"seg_{index:02d}.mp4"
                seg_focus, seg_cuts = (
                    self._focus_window(focus, focus_cuts, seg_start, seg_end)
                    if vertical_mode == "follow"
                    else ([], [])
                )
                progress = _make_ffmpeg_progress(
                    ctx,
                    total_ms=span,
                    start=0.10 + 0.55 * index / total,
                    end=0.10 + 0.55 * (index + 1) / total,
                )

                def build_segment(
                    ffmpeg_bin: str,
                    active: str,
                    decode_threads: int,
                    encode_threads: int,
                    *,
                    _start: int = seg_start,
                    _end: int = seg_end,
                    _dest: Path = seg_path,
                    _focus: list[dict[str, Any]] = seg_focus,
                    _cuts: list[int] = seg_cuts,
                ) -> list[str]:
                    return exporter.build_multirange_segment_args(
                        ffmpeg_bin,
                        src=source,
                        dest=str(_dest),
                        start_ms=_start,
                        end_ms=_end,
                        aspect=aspect,
                        vertical_mode=vertical_mode,
                        crop_x=crop_x,
                        focus=_focus,
                        src_crop=src_crop,
                        focus_cuts=_cuts,
                        fps=fps,
                        has_audio=has_audio,
                        encoder=active,
                        decode_threads=decode_threads,
                        encode_threads=encode_threads,
                    )

                self._ffmpeg._run_with_fallback(
                    build_segment,
                    output=seg_path,
                    encoder=self._encoder_name(),
                    timeout=media_timeout(span / 1000.0),
                    on_log=ctx.log,
                    on_progress=progress,
                    **ctx.guard_kwargs(),
                )
                ctx.check_cancel()
                got = self._ffmpeg.probe(seg_path)
                segment_paths.append(str(seg_path))
                segment_durations.append(max(1, int(got.duration_ms or span)))
                ctx.progress(
                    0.10 + 0.55 * (index + 1) / total,
                    stage=f"第 {index + 1}/{total} 段",
                )

            expected = max(1, sum(segment_durations) - (total - 1) * applied_seam)
            ctx.log(f"拼接 {total} 段（接缝 {applied_seam} ms）")

            def build_concat(
                ffmpeg_bin: str,
                active: str,
                decode_threads: int,
                encode_threads: int,
            ) -> list[str]:
                return exporter.build_multirange_concat_args(
                    ffmpeg_bin,
                    seg_paths=segment_paths,
                    seg_durations_ms=segment_durations,
                    dest=output,
                    seam_crossfade_ms=applied_seam,
                    has_audio=has_audio,
                    subtitle=str(payload.get("subtitle") or ""),
                    subtitle_mode=subtitle_mode,
                    bgm=str(payload.get("bgm") or ""),
                    bgm_volume=float(payload.get("bgm_volume") or audio_mix.BGM_VOLUME),
                    bgm_duck=bool(payload.get("bgm_duck", True)),
                    fade_ms=int(payload.get("fade_ms") or 0),
                    hud_events=self._hud_overlay_events(payload),
                    loudnorm=bool(payload.get("loudnorm")),
                    chapters_meta=str(payload.get("chapters_meta") or ""),
                    fps=fps,
                    encoder=active,
                    decode_threads=decode_threads,
                    encode_threads=encode_threads,
                )

            self._ffmpeg._run_with_fallback(
                build_concat,
                output=Path(output),
                encoder=self._encoder_name(),
                timeout=media_timeout(expected / 1000.0),
                on_log=ctx.log,
                on_progress=_make_ffmpeg_progress(ctx, total_ms=expected, start=0.68, end=0.94),
                **ctx.guard_kwargs(),
            )
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)
        return applied_seam

    def _clip_export_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        mode = str(payload.get("mode") or "precise")
        subtitle_mode = str(payload.get("subtitle_mode") or "none")
        source = str(payload.get("source") or "")
        output = str(payload.get("output") or "")
        start_ms = int(payload.get("start_ms") or 0)
        end_ms = int(payload.get("end_ms") or 0)
        if not Path(source).is_file():
            raise WBError(
                "NOT_FOUND",
                "源视频文件不在了",
                source,
                msg_code="err.SOURCE_VIDEO_MISSING",
            )
        ranges = clip_ranges.normalize_ranges(
            payload.get("ranges") or [{"start_ms": start_ms, "end_ms": end_ms}]
        )
        multi_range = len(ranges) > 1
        effective_ms = max(
            1, int(payload.get("effective_ms") or clip_ranges.effective_duration_ms(ranges))
        )
        seam_ms = int(payload.get("seam_crossfade_ms") or 0) if multi_range else 0
        expected = max(
            1, effective_ms - (len(ranges) - 1) * seam_ms if multi_range else effective_ms
        )
        aspect = str(payload.get("aspect") or "16x9")
        vertical_mode = str(payload.get("vertical_mode") or "center")
        crop_x = reframe.clamp_x(payload.get("crop_x"))
        ctx.progress(0.1)
        line = "精确重编码" if mode == "precise" else "快速切（关键帧对齐）"
        if multi_range:
            line = f"多段拼接 {len(ranges)} 段，" + line
        line += (
            "，烧字幕"
            if subtitle_mode == "hard"
            else "，带软字幕"
            if subtitle_mode == "soft"
            else ""
        )
        if aspect == "9x16":
            label = {"center": "居中", "blur": "模糊背景", "follow": "人脸跟随"}.get(
                vertical_mode, vertical_mode
            )
            line += "，竖屏·" + label
        ctx.log(line)
        if payload.get("bgm"):
            ctx.log(
                "混入背景音乐："
                + Path(str(payload.get("bgm"))).name
                + ("（人声出现时自动压低）" if payload.get("bgm_duck", True) else "")
            )
        if int(payload.get("fade_ms") or 0) > 0:
            ctx.log("淡入淡出 " + str(int(payload.get("fade_ms"))) + " ms")

        src_crop = None
        focus: list[dict[str, Any]] = []
        focus_cuts: list[int] = []
        if aspect == "9x16":
            src_crop = self._src_crop(payload.get("project_id"), source, log=ctx.log)
            if vertical_mode == "follow":
                focus = self._load_focus(payload.get("project_id"))
                # 切点要一起带上：裁剪表达式靠它决定"哪儿该一瞬间换过去"
                meta = _load_json(self._focus_path(payload.get("project_id")))
                if isinstance(meta, dict):
                    for value in meta.get("cuts") or []:
                        try:
                            focus_cuts.append(int(value))
                        except (TypeError, ValueError):
                            continue
                if not focus:
                    # 没有轨迹就退回居中：宁可出一条正的片子，也不出偏的
                    ctx.log("没有跟随轨迹，这段按居中处理")
                    vertical_mode = "center"

        # 帧率：HUD 卡片的 `-framerate` 与滤镜图的时间基准都要它。探不到就按 30，
        # 与 hud_overlay 的默认值一致——宁可差一帧也不要因为 probe 失败而不出片。
        # `getattr` 而不是直接 `.fps`：probe 的返回形状因实现而异（测试夹具、
        # 老版本 probe 都没有 fps 字段），缺字段只该退回默认值，不该让整条导出
        # 因为「拿不到帧率」而失败。
        fps = 30.0
        try:
            fps = float(getattr(self._ffmpeg.probe(source), "fps", 0.0) or 0.0) or 30.0
        except WBError:
            pass

        on_progress = _make_ffmpeg_progress(ctx, total_ms=expected, start=0.10, end=0.85)
        applied_seam = 0
        try:
            if multi_range:
                applied_seam = self._run_multirange_export(
                    ctx,
                    payload,
                    ranges=ranges,
                    source=source,
                    output=output,
                    aspect=aspect,
                    vertical_mode=vertical_mode,
                    crop_x=crop_x,
                    subtitle_mode=subtitle_mode,
                    seam_ms=seam_ms,
                    focus=focus,
                    focus_cuts=focus_cuts,
                    src_crop=src_crop,
                )
                expected = max(1, effective_ms - (len(ranges) - 1) * applied_seam)
            else:
                self._ffmpeg.export_clip(
                    source,
                    output,
                    start_ms=start_ms,
                    end_ms=end_ms,
                    mode=mode,
                    subtitle=str(payload.get("subtitle") or ""),
                    subtitle_mode=subtitle_mode,
                    aspect=aspect,
                    vertical_mode=vertical_mode,
                    crop_x=crop_x,
                    focus=focus,
                    duration_ms=expected,
                    src_crop=src_crop,
                    focus_cuts=focus_cuts,
                    bgm=str(payload.get("bgm") or ""),
                    bgm_volume=float(payload.get("bgm_volume") or audio_mix.BGM_VOLUME),
                    bgm_duck=bool(payload.get("bgm_duck", True)),
                    fade_ms=int(payload.get("fade_ms") or 0),
                    hud_events=self._hud_overlay_events(payload),
                    loudnorm=bool(payload.get("loudnorm")),
                    chapters_meta=str(payload.get("chapters_meta") or ""),
                    fps=fps,
                    encoder=self._encoder_name(),
                    on_progress=on_progress,
                    on_log=ctx.log,
                    **ctx.guard_kwargs(),
                )
        except WBError:
            # 被杀掉的 ffmpeg 会留下一个"半截 mp4"：播放器打不开、体积还不小，
            # 用户会以为导出成功了。取消/失败一律删掉，别让他去猜。
            try:
                Path(output).unlink(missing_ok=True)
            except OSError:
                pass
            raise
        ctx.progress(0.85)
        info = self._ffmpeg.probe(output)
        actual = int(getattr(info, "duration_ms", 0) or 0)
        delta = exporter.duration_delta_ms(expected, actual)
        note = exporter.offset_note(mode, delta)
        if note:
            ctx.log(note)
        size = Path(output).stat().st_size
        # wb_asset 没有 notes 列；模式/偏移这类信息存在任务结果里（clip.exports 合并两边）
        asset = self.repo.asset_upsert(
            str(payload.get("project_id") or ""),
            "export",
            output,
            bytes=size,
            status="ready",
            duration_ms=actual,
        )
        self.events.emit_now(
            "clip.updated",
            {"project_id": payload.get("project_id"), "reason": "export"},
        )
        return {
            "asset_id": asset.get("id") if isinstance(asset, dict) else "",
            "path": output,
            "name": Path(output).name,
            "bytes": size,
            "duration_ms": actual,
            "expected_ms": expected,
            "offset_ms": abs(delta),
            "delta_ms": delta,
            "mode": mode,
            "subtitle_mode": subtitle_mode,
            "aspect": aspect,
            "vertical_mode": vertical_mode,
            "crop_x": crop_x,
            "ranges_count": len(ranges),
            "effective_ms": effective_ms,
            "seam_crossfade_ms": applied_seam,
            "src_crop": src_crop,
            # 跟随退居中时 vertical_mode 已经改成 center，这里把"实际用了几个人脸点"写出来，
            # 队列与验收脚本才分得清"真跟随"和"没轨迹退回居中"
            "focus_points": len(focus),
            "note": note,
            "audio": audio_mix.describe(
                bgm_name=Path(str(payload.get("bgm") or "")).name,
                bgm=bool(payload.get("bgm")),
                volume=payload.get("bgm_volume"),
                duck=bool(payload.get("bgm_duck", True)),
                fade_ms=payload.get("fade_ms"),
                span_ms=expected,
                loudnorm=bool(payload.get("loudnorm")),
            ),
            # Q8：把「这一版带了什么」写进任务结果，验收与前端都读这里，
            # 不用再去反解 payload。
            "hud": {
                "enabled": bool(payload.get("hud_mode")),
                "mode": str(payload.get("hud_mode") or ""),
                "style": str(payload.get("hud_style") or ""),
                "position": str(payload.get("hud_position") or ""),
                # cards 只数大卡，badges 数迷你角标：card_and_badge 下
                # 一章出 2 个事件，混在一起看不出模式是否真生效。
                "cards": len(
                    [
                        e
                        for e in (payload.get("hud_events") or [])
                        if str(e.get("kind") or "card") == "card"
                    ]
                ),
                "badges": len(
                    [
                        e
                        for e in (payload.get("hud_events") or [])
                        if str(e.get("kind") or "") == "badge"
                    ]
                ),
                "total": len(payload.get("hud_events") or []),
            },
            "loudnorm": bool(payload.get("loudnorm")),
            "chapters": [dict(row) for row in (payload.get("chapter_rows") or [])],
            "chapters_meta": str(payload.get("chapters_meta") or ""),
            # 成片导出完，B 站简介那段文本可以直接复制走。前端不用再单独调
            # clip.chapters.text 一次——那个接口是给「还没导出时先看一眼」用的。
            "chapters_text": chapters_export.format_bilibili_chapters(
                payload.get("chapter_rows") or []
            ),
        }

    # ------------------------------------------------------- Q8 合并导出 / 章节

    def _clip_merged_candidate(
        self,
        project_id: str,
        candidate_ids: list[str] | None,
    ) -> dict[str, Any]:
        """把若干候选捏成**一个**合成候选（多段 ranges + merged_from）。

        `clip.export.merged` 与 `clip.chapters.text` 的 candidate_ids 分支共用
        这一份：两处若各写一遍，合并范围的口径迟早会分叉——用户看到的章节文本
        和真导出出来的片子对不上，是最难查的那类错。

        顺序按传入顺序，**不按时间重排**：用户可能就是要「结尾放开头前面」。
        不给 id 就是整期合并，取全部 segment 按时间排。
        """
        project = self.repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "找不到这个项目")
        rows: list[dict[str, Any]] = []
        if candidate_ids:
            fetched: list[dict[str, Any]] = []
            seen_requested: set[str] = set()
            for raw_cid in candidate_ids:
                cid = str(raw_cid or "").strip()
                if not cid or cid in seen_requested:
                    continue
                seen_requested.add(cid)
                row = self.repo.candidate_get(cid)
                if not row:
                    raise WBError("NOT_FOUND", f"找不到候选 {cid}")
                if str(row.get("project_id")) != str(project_id):
                    raise WBError("VALIDATION", "只能合并同一个项目里的切片")
                fetched.append(row)
            by_id = {str(row.get("id") or ""): row for row in fetched}
            for row in fetched:
                ancestor = str(row.get("parent_id") or "").strip()
                visited: set[str] = set()
                covered = False
                while ancestor and ancestor not in visited:
                    visited.add(ancestor)
                    if ancestor in by_id:
                        covered = True
                        break
                    parent_row = self.repo.candidate_get(ancestor)
                    ancestor = str((parent_row or {}).get("parent_id") or "").strip()
                if not covered:
                    rows.append(row)
        else:
            rows = [
                row
                for row in self.repo.candidate_list(project_id)
                if str(row.get("kind")) == "segment" and not str(row.get("parent_id") or "").strip()
            ]
            rows.sort(key=lambda r: int(r.get("start_ms") or 0))
        if not rows:
            raise WBError("CONFLICT", "这个项目还没有可合并的章节")

        # 摊平成一个大 ranges：每条候选自己的多段子区间也要保住（去水切片就是
        # 多段的）。
        flat: list[dict[str, Any]] = []
        for row in rows:
            row_ranges = row.get("ranges") or [
                {"start_ms": int(row["start_ms"]), "end_ms": int(row["end_ms"])}
            ]
            for seg in row_ranges:
                flat.append({"start_ms": int(seg["start_ms"]), "end_ms": int(seg["end_ms"])})
        merged = dict(rows[0])
        merged["id"] = str(rows[0]["id"])
        merged["title"] = str(project.get("title") or "合并成片")
        merged["kind"] = "segment"
        merged["ranges"] = flat
        merged["merged_from"] = [str(row["id"]) for row in rows]
        merged["start_ms"] = min(int(s["start_ms"]) for s in flat)
        merged["end_ms"] = max(int(s["end_ms"]) for s in flat)
        return merged

    def clip_export_merged(
        self,
        project_id: str = "",
        candidate_ids: list[str] | None = None,
        mode: str = "precise",
        subtitle_mode: str = "none",
        aspect: str = "16x9",
        vertical_mode: str = "center",
        crop_x: float = 0.5,
        style_id: str = "",
        bgm: str = "",
        bgm_volume: float = -1,
        bgm_duck: bool | None = None,
        fade_ms: int = -1,
        hud_enabled: bool = False,
        hud_mode: str = "chapter_card",
        hud_style: str = "dark",
        hud_position: str = "top_left",
        hud_duration_sec: float = 5.0,
        loudnorm: bool = False,
        write_chapters: bool = False,
        strip_punctuation: bool = False,
        output_name: str = "",
        out_dir: str = "",
    ) -> dict[str, Any]:
        """把多个切片合并成**一条**成片导出（异步任务）。

        与 `clip.export.batch` 的分工：batch 是「N 条候选 → N 个文件」，这里是
        「N 条候选 → 1 个文件」。合并靠的是把每条的 ranges 摊平成一个大 ranges
        列表，交给已有的多段拼接路径——不新写一条拼接实现，接缝数学、软字幕
        重映射、focus 平移全部复用。
        """
        project = self.repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "找不到这个项目")
        merged = self._clip_merged_candidate(project_id, candidate_ids)
        flat = merged["ranges"]
        # 合并成片天然是多段，fast 的 `-c copy` 做不了；计划层还会再挡一次，
        # 但这里先升级，用户不必为「勾了合并又选了 fast」跑一次报错。
        if len(flat) > 1 and mode == "fast":
            mode = "precise"

        payload = self._clip_export_plan(
            project_id,
            merged,
            mode=mode,
            subtitle_mode=subtitle_mode,
            aspect=aspect,
            vertical_mode=vertical_mode,
            crop_x=crop_x,
            style_id=style_id,
            bgm=bgm,
            bgm_volume=bgm_volume,
            bgm_duck=bgm_duck,
            fade_ms=fade_ms,
            hud_enabled=hud_enabled,
            hud_mode=hud_mode,
            hud_style=hud_style,
            hud_position=hud_position,
            hud_duration_sec=hud_duration_sec,
            loudnorm=loudnorm,
            write_chapters=write_chapters,
            strip_punctuation=strip_punctuation,
            output_name=output_name,
            out_dir=out_dir,
        )
        # merged_from 由 _clip_merged_candidate 算好，但 _clip_export_plan 不认
        # 这个键（它不是导出参数），所以在这里补进 payload——计划函数保持只管
        # ffmpeg 需要的字段，来源信息由调用方标注。
        payload["merged_from"] = list(merged.get("merged_from") or [])
        try:
            job = self.jobs.submit("clip.export", project_id, payload)
        except Exception:
            self._release_export_output(str(payload.get("output") or ""))
            raise
        return {"job": job, "merged_from": payload["merged_from"]}

    def _clip_whole_project_candidate(self, project_id: str) -> dict[str, Any]:
        """整片范围的合成候选：把所有顶层章节按时间摊成一条。

        「顶层」的判据是 `parent_id` 为空——有父节点的小节属于它父章的区间，
        再算一遍会让同一段时间出现两张卡/两行文本。若项目里所有 segment 都有
        父节点（分章数据是纯两级），退回按时间去重，至少不会空手而归。

        这里只造一个形状与候选同构的 dict，好让它走同一个 `_clip_chapter_slots`。
        """
        rows = [
            row for row in self.repo.candidate_list(project_id) if str(row.get("kind")) == "segment"
        ]
        if not rows:
            raise WBError("CONFLICT", "这个项目还没有章节", msg_code="err.CLIP_HUD_NO_CHAPTERS")
        top = [row for row in rows if not row.get("parent_id")]
        picked = top or rows
        picked.sort(key=lambda r: int(r.get("start_ms") or 0))
        flat: list[dict[str, Any]] = []
        for row in picked:
            row_ranges = row.get("ranges") or [
                {"start_ms": int(row["start_ms"]), "end_ms": int(row["end_ms"])}
            ]
            for seg in row_ranges:
                flat.append({"start_ms": int(seg["start_ms"]), "end_ms": int(seg["end_ms"])})
        project = self.repo.project_get(project_id) or {}
        merged = dict(picked[0])
        merged["id"] = str(picked[0]["id"])
        merged["title"] = str(project.get("title") or "全片")
        merged["kind"] = "segment"
        merged["ranges"] = flat
        # merged_from 留空：这些章节是「整片」的自然组成，不是用户勾选合并的，
        # 设成非空会让 _clip_chapter_source_rows 走合并分支、丢掉子小节。
        merged["merged_from"] = []
        # 但必须显式标出「我是整片合成体」：否则 _clip_chapter_source_rows 会
        # 按「候选本身是 segment」处理，把 picked[0] 当章节、把它的 title
        # （上面刚改成项目名）也当成一章，输出「开场·上半 / HUD 项目」这种鬼东西。
        merged["chapter_scope"] = "project"
        merged["start_ms"] = min(int(s["start_ms"]) for s in flat)
        merged["end_ms"] = max(int(s["end_ms"]) for s in flat)
        return merged

    def _resolve_chapter_candidate(
        self,
        project_id: str,
        candidate: dict[str, Any],
    ) -> dict[str, Any]:
        """将当前选中候选向上追溯到所属顶层大章（用于「当前大章」章节空降简介）。

        1. 沿 parent_id 向上走（带 visited 防环），取沿途遇到的最高层 segment；
        2. 若链路里没有 segment（如无 parent_id 的孤立高光），按有效区间时间重叠
           优先匹配顶层大章（重叠毫秒降序、起点升序），无顶层大章时退回任意重叠
           segment；仍无匹配则保留原候选。
        """
        visited: set[str] = set()
        cur: dict[str, Any] | None = candidate
        top_segment: dict[str, Any] | None = None
        while cur is not None:
            cid = str(cur.get("id") or "")
            if cid:
                if cid in visited:
                    break
                visited.add(cid)
            if str(cur.get("kind") or "") == "segment":
                top_segment = cur
            parent_id = cur.get("parent_id")
            if not parent_id:
                break
            parent_id_str = str(parent_id)
            if parent_id_str in visited:
                break
            cur = self.repo.candidate_get(parent_id_str)
        if top_segment is not None:
            return top_segment

        target_ranges = clip_ranges.normalize_ranges(
            candidate.get("ranges")
            or [
                {
                    "start_ms": int(candidate.get("start_ms") or 0),
                    "end_ms": int(candidate.get("end_ms") or 0),
                }
            ]
        )
        if not target_ranges:
            return candidate

        segments = [
            row
            for row in self.repo.candidate_list(project_id)
            if str(row.get("kind") or "") == "segment"
        ]
        top_segments = [row for row in segments if not row.get("parent_id")]
        pool = top_segments or segments

        best_row: dict[str, Any] | None = None
        best_key: tuple[int, int] | None = None
        for row in pool:
            row_ranges = clip_ranges.normalize_ranges(
                row.get("ranges")
                or [
                    {
                        "start_ms": int(row.get("start_ms") or 0),
                        "end_ms": int(row.get("end_ms") or 0),
                    }
                ]
            )
            overlap_ms = 0
            for outer in row_ranges:
                o_start = int(outer["start_ms"])
                o_end = int(outer["end_ms"])
                for inner in target_ranges:
                    left = max(o_start, int(inner["start_ms"]))
                    right = min(o_end, int(inner["end_ms"]))
                    if right > left:
                        overlap_ms += right - left
            if overlap_ms <= 0:
                continue
            key = (-overlap_ms, int(row.get("start_ms") or 0))
            if best_key is None or key < best_key:
                best_key = key
                best_row = row
        return best_row or candidate

    def clip_chapters_text(
        self,
        project_id: str = "",
        candidate_id: str = "",
        candidate_ids: list[str] | None = None,
    ) -> dict[str, Any]:
        """只读：章节清单 + B 站简介可直接粘贴的纯文本。

        不导出、不落盘、不改库。前端拿 `text` 塞进「复制简介」按钮，拿 `rows`
        渲列表。

        三种范围，优先级从高到低——前端三个按钮（全片 / 本节 / 已勾选合并）
        各对应一种，不需要自己算时间轴：

        1. candidate_ids 非空 → 与 `clip.export.merged` 同一份合并口径；
        2. candidate_id 非空 → 单候选（它自己 + 子小节，或它覆盖到的章节）；
        3. 只给 project_id → 全片：优先顶层大章（有子小节时子小节不算独立章），
           没有层级关系就按时间去重。
        """
        pid = project_id
        if candidate_ids:
            # 合并范围：先按与导出完全相同的方式捏出合成候选，再走同一套
            # chapter_slots。两处若各写一遍，用户看到的文本会和成片对不上。
            if not pid:
                first = self.repo.candidate_get(str(candidate_ids[0]))
                if first:
                    pid = str(first["project_id"])
            if not pid:
                raise WBError("VALIDATION", "要指定项目")
            candidate = self._clip_merged_candidate(pid, list(candidate_ids))
        elif candidate_id:
            candidate = self.repo.candidate_get(candidate_id)
            if not candidate:
                raise WBError(
                    "NOT_FOUND", "找不到这个候选", msg_code="err.CLIP_CANDIDATE_NOT_FOUND"
                )
            pid = pid or str(candidate["project_id"])
            candidate = self._resolve_chapter_candidate(pid, candidate)
        else:
            if not pid:
                raise WBError("VALIDATION", "要指定项目或候选")
            candidate = self._clip_whole_project_candidate(pid)
        ranges = clip_ranges.normalize_ranges(
            candidate.get("ranges")
            or [
                {
                    "start_ms": int(candidate["start_ms"]),
                    "end_ms": int(candidate["end_ms"]),
                }
            ]
        )
        if not ranges:
            raise WBError("VALIDATION", "候选没有有效的导出区间")
        seam = self._multirange_seam_ms(self._clip_source_path(pid), ranges)
        slots = self._clip_chapter_slots(
            pid,
            candidate,
            ranges=ranges,
            crossfade_ms=seam,
            prefer_children=bool(candidate_id and not candidate_ids),
        )
        total = max(1, clip_ranges.effective_duration_ms(ranges))
        from video_workbench.core import chapters_export

        lint = chapters_export.analyze_bilibili_chapters(slots)
        return {
            # 回显范围，前端不用猜这次算的是哪一种
            "scope": "merged" if candidate_ids else ("candidate" if candidate_id else "project"),
            "project_id": pid,
            "candidate_id": str(candidate["id"]),
            "candidate_ids": [str(cid) for cid in (candidate_ids or [])],
            "total_ms": total,
            "rows": chapters_export.chapter_rows(slots, total),
            "text": chapters_export.format_bilibili_chapters(slots),
            "truncated_count": lint["truncated_count"],
            "short_gap_count": lint["short_gap_count"],
            "over_limit_count": lint["over_limit_count"],
            "max_count": lint["max_count"],
        }

    @staticmethod
    def _clip_compact_pair_title(a: dict[str, Any], b: dict[str, Any]) -> str:
        ta = str(a.get("title") or "").strip()
        tb = str(b.get("title") or "").strip()
        if ta and tb and ta != tb:
            raw = f"{ta}·{tb}"
        else:
            raw = ta or tb or "章节"
        return chapters_export.sanitize_bilibili_title(raw) or "章节"

    def _clip_merge_subsection_pair(
        self,
        project_id: str,
        left: dict[str, Any],
        right: dict[str, Any],
    ) -> dict[str, Any]:
        """把 right 小节并入 left 小节：保留去水 ranges 并集、迁走高光、删被吸收项。"""

        def _ranges_of(row: dict[str, Any]) -> list[dict[str, Any]]:
            return [
                {"start_ms": int(seg["start_ms"]), "end_ms": int(seg["end_ms"])}
                for seg in (
                    row.get("ranges")
                    or [{"start_ms": int(row["start_ms"]), "end_ms": int(row["end_ms"])}]
                )
            ]

        merged_ranges = clip_ranges.normalize_ranges(_ranges_of(left) + _ranges_of(right))
        score_left = int(left.get("score") or 0)
        score_right = int(right.get("score") or 0)
        better, fallback = (left, right) if score_left >= score_right else (right, left)
        notes = dict(left.get("notes") or {})
        top_chapter = not str(left.get("parent_id") or "")
        notes["tier"] = "chapter" if top_chapter else "section"
        if not top_chapter:
            notes.pop("chapter_key", None)
        subtitle = str(better.get("subtitle") or notes.get("subtitle") or "").strip()
        if not subtitle:
            subtitle = str(fallback.get("subtitle") or "").strip()
        if subtitle:
            notes["subtitle"] = subtitle
        reason = (
            str(better.get("reason") or "").strip() or str(fallback.get("reason") or "").strip()
        )
        left_id = str(left["id"])
        right_id = str(right["id"])
        fields: dict[str, Any] = {
            "ranges": merged_ranges,
            "score": max(score_left, score_right),
            "title": self._clip_compact_pair_title(left, right),
            "notes": notes,
        }
        if reason:
            fields["reason"] = reason
        fresh = self.repo.candidate_update(left_id, **fields)
        for child in self._clip_children(project_id, right_id):
            self.repo.candidate_update(str(child["id"]), parent_id=left_id)
        self.repo.candidate_delete(right_id)
        return fresh

    def clip_chapters_compact(
        self,
        project_id: str = "",
        candidate_id: str = "",
        candidate_ids: list[str] | None = None,
        max_count: int = chapters_export.BILIBILI_CHAPTER_MAX_COUNT,
    ) -> dict[str, Any]:
        """一键合并相邻短章至 ≤max_count（Q2-A），绝不静默丢弃章节内容。

        三种范围与 clip.chapters.text 对齐；锁定（status == "locked"）章节不参与合并，
        merged 范围只在同一父大章内部合并相邻小节。幂等：数量已达标时不改库不发事件。
        """
        limit = int(max_count)
        if limit < 1:
            raise WBError("VALIDATION", "max_count 必须 ≥ 1")

        def _is_locked(row: dict[str, Any]) -> bool:
            return str(row.get("status") or "") == "locked"

        def _sort_rows(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
            return sorted(
                rows, key=lambda r: (int(r.get("start_ms") or 0), int(r.get("end_ms") or 0))
            )

        def _pair_duration(a: dict[str, Any], b: dict[str, Any]) -> int:
            raws: list[dict[str, int]] = []
            for row in (a, b):
                for seg in row.get("ranges") or [
                    {"start_ms": int(row["start_ms"]), "end_ms": int(row["end_ms"])}
                ]:
                    raws.append({"start_ms": int(seg["start_ms"]), "end_ms": int(seg["end_ms"])})
            return clip_ranges.effective_duration_ms(clip_ranges.normalize_ranges(raws))

        pid = project_id
        scope = "merged" if candidate_ids else ("candidate" if candidate_id else "project")
        section_parent_id = ""

        if scope == "merged":
            if not pid:
                first = self.repo.candidate_get(str(candidate_ids[0]))
                if first:
                    pid = str(first["project_id"])
            if not pid:
                raise WBError("VALIDATION", "要指定项目")
            merged_items: list[dict[str, Any]] = []
            seen_ids: set[str] = set()
            for cid in candidate_ids or []:
                row = self.repo.candidate_get(str(cid))
                if not row:
                    raise WBError("NOT_FOUND", f"找不到候选 {cid}")
                if str(row.get("project_id") or "") != pid:
                    raise WBError("VALIDATION", "只能收敛同一个项目里的章节")
                sub_segments = [
                    child
                    for child in self._clip_children(pid, str(row["id"]))
                    if str(child.get("kind")) == "segment"
                ]
                expanded = self._clip_leaf_segments(pid, row) if sub_segments else [row]
                for leaf in expanded or [row]:
                    lid = str(leaf.get("id") or "")
                    if lid and lid not in seen_ids:
                        seen_ids.add(lid)
                        merged_items.append(leaf)
            items = _sort_rows(merged_items)
        elif scope == "candidate":
            candidate = self.repo.candidate_get(candidate_id)
            if not candidate:
                raise WBError(
                    "NOT_FOUND", "找不到这个候选", msg_code="err.CLIP_CANDIDATE_NOT_FOUND"
                )
            pid = pid or str(candidate["project_id"])
            chapter_row = self._resolve_chapter_candidate(pid, candidate)
            section_parent_id = str(chapter_row["id"])
            items = [
                leaf
                for leaf in _sort_rows(self._clip_leaf_segments(pid, chapter_row))
                if str(leaf.get("id") or "") != section_parent_id
            ]
            if not items and str(chapter_row.get("kind") or "") == "segment":
                items = [chapter_row]
        else:
            if not pid:
                raise WBError("VALIDATION", "要指定项目")
            items = _sort_rows(
                [
                    row
                    for row in self.repo.candidate_list(pid)
                    if str(row.get("kind")) == "segment" and not row.get("parent_id")
                ]
            )

        before_count = len(items)
        merged_pairs = 0
        deleted_ids: set[str] = set()
        merged_into: dict[str, str] = {}
        touched_parents: set[str] = set()
        if section_parent_id:
            touched_parents.add(section_parent_id)

        while len(items) > limit:
            eligible: list[tuple[int, int, dict[str, Any], dict[str, Any]]] = []
            if scope == "merged":
                groups: dict[str, list[dict[str, Any]]] = {}
                for item in items:
                    par = str(item.get("parent_id") or "")
                    groups.setdefault(par, []).append(item)
                for group_items in groups.values():
                    for idx in range(len(group_items) - 1):
                        a, b = group_items[idx], group_items[idx + 1]
                        if not _is_locked(a) and not _is_locked(b):
                            eligible.append((_pair_duration(a, b), idx, a, b))
            else:
                for idx in range(len(items) - 1):
                    a, b = items[idx], items[idx + 1]
                    same_parent = str(a.get("parent_id") or "") == str(b.get("parent_id") or "")
                    if same_parent and not _is_locked(a) and not _is_locked(b):
                        eligible.append((_pair_duration(a, b), idx, a, b))
            if not eligible:
                break
            _, _, a, b = min(
                eligible,
                key=lambda entry: (
                    entry[0],
                    int(entry[2].get("start_ms") or 0),
                    str(entry[2].get("id") or ""),
                ),
            )
            a_id, b_id = str(a["id"]), str(b["id"])
            if scope == "project":
                merged_result = self._clip_merge_chapters_impl(
                    pid,
                    [a_id, b_id],
                    self._clip_compact_pair_title(a, b),
                    emit_event=False,
                    reason="一键收敛合并 2 个小节",
                )
                new_row = merged_result["chapter"]
                new_id = str(new_row["id"])
                for cid in (a_id, b_id):
                    if self.repo.candidate_get(cid) is None:
                        deleted_ids.add(cid)
                        merged_into[cid] = new_id
            else:
                new_row = self._clip_merge_subsection_pair(pid, a, b)
                deleted_ids.add(b_id)
                merged_into[b_id] = str(new_row["id"])
                parent_key = str(new_row.get("parent_id") or "")
                if parent_key:
                    touched_parents.add(parent_key)
            items = _sort_rows(
                [new_row if str(x["id"]) == a_id else x for x in items if str(x["id"]) != b_id]
            )
            merged_pairs += 1

        after_count = len(items)
        if merged_pairs > 0:
            if scope != "project":
                for parent_id in sorted(touched_parents):
                    if not parent_id:
                        continue
                    p_row = self.repo.candidate_get(parent_id)
                    if not p_row:
                        continue
                    p_kids = _sort_rows(
                        [
                            c
                            for c in self._clip_children(pid, parent_id)
                            if str(c.get("kind")) == "segment"
                        ]
                    )
                    p_notes = dict(p_row.get("notes") or {})
                    p_notes["section_ids"] = [str(k["id"]) for k in p_kids]
                    self.repo.candidate_update(parent_id, notes=p_notes)
            self.events.emit_now("clip.updated", {"project_id": pid, "reason": "chapters_compact"})

        def _follow_survivor(cid: str) -> str:
            cur = cid
            seen_chain: set[str] = set()
            while cur in merged_into and cur not in seen_chain:
                seen_chain.add(cur)
                cur = merged_into[cur]
            return cur

        survivor_candidate_id = ""
        if scope == "candidate":
            if candidate_id in deleted_ids:
                resolved = _follow_survivor(candidate_id)
                survivor_candidate_id = (
                    resolved if self.repo.candidate_get(resolved) else section_parent_id
                )
            else:
                survivor_candidate_id = candidate_id
        elif scope == "project" and merged_pairs > 0:
            # project scope 合并后回填真实幸存的章节 id（items 为合并循环后的存活列表）
            for row in items:
                rid = str(row.get("id") or "")
                if rid and rid not in deleted_ids:
                    survivor_candidate_id = rid
                    break

        survivor_candidate_ids: list[str] = []
        if scope == "merged":
            for raw_id in candidate_ids or []:
                cid = str(raw_id)
                resolved = cid if cid not in deleted_ids else _follow_survivor(cid)
                if (
                    resolved
                    and resolved not in survivor_candidate_ids
                    and self.repo.candidate_get(resolved) is not None
                ):
                    survivor_candidate_ids.append(resolved)

        return {
            "scope": scope,
            "project_id": pid,
            "max_count": limit,
            "before_count": before_count,
            "after_count": after_count,
            "merged_pairs": merged_pairs,
            "remaining_over_limit": max(0, after_count - limit),
            "deleted_ids": sorted(deleted_ids),
            "survivor_candidate_id": survivor_candidate_id,
            "survivor_candidate_ids": survivor_candidate_ids,
        }

    def clip_hud_preview(
        self,
        project_id: str = "",
        candidate_id: str = "",
        index: int = 1,
        title: str = "",
        subtitle: str = "",
        hud_mode: str = "chapter_card",
        hud_style: str = "dark",
        hud_position: str = "top_left",
        aspect: str = "16x9",
    ) -> dict[str, Any]:
        """只读：渲一张章节卡 PNG 落 cache，返回路径与尺寸。

        给设置页做「所见即所得」：用户改样式/位置/文案，前端调这个拿图，
        不必先导出一条片子才知道卡片长什么样。
        """
        from video_workbench.core import hud_overlay

        if hud_mode not in hud_overlay.HUD_MODES:
            raise WBError("VALIDATION", "章节卡模式只能是 " + " / ".join(hud_overlay.HUD_MODES))
        if hud_style not in hud_overlay.HUD_STYLES:
            raise WBError("VALIDATION", "章节卡样式只能是 " + " / ".join(hud_overlay.HUD_STYLES))
        if hud_position not in hud_overlay.HUD_POSITIONS:
            raise WBError("VALIDATION", "章节卡位置只能是 " + " / ".join(hud_overlay.HUD_POSITIONS))
        aspect = exporter.normalize_aspect(aspect)
        # 文案优先用调用方给的；没给就从候选的 subtitle 兜底，再没有就用标题。
        if candidate_id and not (title and subtitle):
            row = self.repo.candidate_get(candidate_id)
            if row:
                title = title or str(row.get("title") or "")
                subtitle = subtitle or str(row.get("subtitle") or "")
        entry = hud_overlay.ChapterHudEntry(int(index) or 1, title or "章节标题", subtitle)
        if aspect == "9x16":
            width, height = reframe.WIDTH, reframe.HEIGHT
        else:
            width, height = 1920, 1080
        # 两种模式的主图都是**大卡**：card_and_badge 是「大卡 + 角标」，不是
        # 「只有角标」。上一版把 chapter_card 渲成角标、把 card_and_badge 也
        # 只渲一张卡，前端拿到的预览和成片对不上。
        image, x, y = hud_overlay.render_chapter_card(
            entry, width=width, height=height, style=hud_style, position=hud_position
        )
        out_dir = Path(self.cfg.cache_root) / "hud" / "preview"
        out_dir.mkdir(parents=True, exist_ok=True)
        name = f"preview-{hud_mode}-{hud_style}-{hud_position}-{aspect}.png"
        target = out_dir / name
        image.save(target)
        badge_path = ""
        badge_width = 0
        badge_height = 0
        badge_x = 0
        badge_y = 0
        if hud_mode == "card_and_badge":
            pill, badge_x, badge_y = hud_overlay.render_mini_pill(
                entry, width=width, height=height, style=hud_style, position=hud_position
            )
            badge_target = out_dir / f"preview-badge-{hud_style}-{hud_position}-{aspect}.png"
            pill.save(badge_target)
            badge_path = str(badge_target)
            badge_width = int(pill.width)
            badge_height = int(pill.height)
        return {
            "path": str(target),
            # 画幅与卡片要分开报：`render_*` 返回的是**卡片本身**（贴图），
            # 不是整幅画布。混成一个字段会让前端把卡片按画幅缩放。
            "canvas_width": int(width),
            "canvas_height": int(height),
            "card_width": int(image.width),
            "card_height": int(image.height),
            "x": int(x),
            "y": int(y),
            "mode": hud_mode,
            "style": hud_style,
            "position": hud_position,
            "aspect": aspect,
            # 角标只在 card_and_badge 下存在；chapter_card 明确回空串 + 0，
            # 前端不用再猜「这个字段是不是没实现」。
            "badge_path": badge_path,
            "badge_width": badge_width,
            "badge_height": badge_height,
            "badge_x": int(badge_x),
            "badge_y": int(badge_y),
            "description": hud_overlay.describe(
                mode=hud_mode,
                style=hud_style,
                position=hud_position,
                duration_ms=int(hud_overlay.HUD_DEFAULT_DURATION_SEC * 1000),
                chapter_count=1,
            ),
        }

    # ---------------------------------------------------------------- 交付（P6-04）

    def nle_info(self) -> dict[str, Any]:
        """五个 NLE 通道各是什么、本机有没有对应的软件。只读探测，不启动它们。

        能力字段（tier / compat_status / compat_code / capabilities）的唯一真源是
        nle.CHANNEL_CAPABILITIES；这里只负责把本机探测结果映射成 note 与 note_code，
        不另写一份通道能力表。
        """
        raw_apps = nle.detect_apps() or {}

        def _app(key: str) -> dict[str, Any]:
            item = raw_apps.get(key) or {}
            if not isinstance(item, dict):
                item = {}
            root = str(item.get("root") or "")
            return {
                "found": bool(item.get("found")),
                "root": Path(root).name if root else "",
            }

        jianying_raw = raw_apps.get("jianying") or {}
        if not isinstance(jianying_raw, dict):
            jianying_raw = {}
        jianying = _app("jianying")
        jianying["edition"] = str(jianying_raw.get("edition") or "")
        jianying["version"] = str(jianying_raw.get("version") or "")
        apps = {
            "jianying": jianying,
            "resolve": _app("resolve"),
            "premiere": _app("premiere"),
        }
        capcut = apps["jianying"]["edition"] == "capcut"
        notes = {
            "fcpxml": (
                "已检测到达芬奇，可导入 .fcpxml 工程"
                if apps["resolve"]["found"]
                else "FCPXML 是专业剪辑通用工程格式，可导入达芬奇 / Premiere"
            ),
            "otio": (
                "已检测到达芬奇，用「文件 → 导入 → 时间线」打开 .otio"
                if apps["resolve"]["found"]
                else "没检测到达芬奇；.otio 是标准 OpenTimelineIO，别的剪辑软件也能读"
            ),
            "premiere_xml": (
                "已检测到 Premiere，可导入 .xml 工程"
                if apps["premiere"]["found"]
                else "Premiere XML 可导入 Premiere Pro 或兼容的剪辑软件"
            ),
            "bundle": "素材 + 字幕 + 文案 + 说明，手动拖进任何剪辑软件",
            "jianying": (
                (
                    "已检测到 CapCut 草稿箱，可以直接放进去"
                    if capcut
                    else "已检测到剪映草稿箱，可以直接放进去"
                )
                if apps["jianying"]["found"]
                else (
                    "没检测到 CapCut 草稿箱，草稿会写到项目的 export/jianying 下"
                    if capcut
                    else "没检测到剪映草稿箱，草稿会写到项目的 export/jianying 下"
                )
            ),
        }
        note_codes = {
            "fcpxml": (
                "nle.fcpxml.detected" if apps["resolve"]["found"] else "nle.fcpxml.fallback"
            ),
            "otio": "nle.otio.detected" if apps["resolve"]["found"] else "nle.otio.fallback",
            "premiere_xml": (
                "nle.premiere_xml.detected"
                if apps["premiere"]["found"]
                else "nle.premiere_xml.fallback"
            ),
            "bundle": "nle.bundle.note",
            "jianying": (
                ("nle.capcut.detected" if apps["jianying"]["found"] else "nle.capcut.fallback")
                if capcut
                else (
                    "nle.jianying.detected"
                    if apps["jianying"]["found"]
                    else "nle.jianying.fallback"
                )
            ),
        }
        channels = []
        for key in nle.CHANNELS:
            caps = nle.CHANNEL_CAPABILITIES[key]
            channels.append(
                {
                    "key": key,
                    "label": nle.CHANNEL_LABELS[key],
                    "note": notes[key],
                    "ready": True,
                    "tier": caps["tier"],
                    "compat_status": caps["compat_status"],
                    "compat_code": caps["compat_code"],
                    "note_code": note_codes[key],
                    "note_params": (
                        {
                            "edition": apps["jianying"]["edition"],
                            "version": apps["jianying"]["version"],
                        }
                        if key == "jianying"
                        else {}
                    ),
                    "capabilities": dict(caps["capabilities"]),
                }
            )
        return {
            "channels": channels,
            "apps": apps,
            "default_channel": nle.DEFAULT_CHANNEL,
        }

    def clip_deliver(
        self,
        project_id: str = "",
        candidate_id: str = "",
        channel: str = "jianying",
        place_in_app: bool = False,
        candidate_ids: list[str] | None = None,
        order_mode: str = "timeline",
    ) -> dict[str, Any]:
        if order_mode not in ("timeline", "selection"):
            raise WBError(
                "VALIDATION",
                "排序方式只能是「按原片时间 / 按勾选顺序」",
                msg_code="err.NLE_ORDER_MODE_INVALID",
            )
        if candidate_ids is not None:
            if not candidate_ids:
                raise WBError(
                    "VALIDATION",
                    "至少选择一个片段",
                    msg_code="err.CLIP_SELECTION_EMPTY",
                )
            raw_ids: list[str] = []
            for item in candidate_ids:
                cid = str(item or "").strip()
                if not cid:
                    raise WBError("VALIDATION", "候选 ID 不能为空")
                raw_ids.append(cid)
        else:
            raw_ids = [str(candidate_id or "")]
        unique_ids = list(dict.fromkeys(raw_ids))
        candidates = [self._candidate_or_404(cid) for cid in unique_ids]
        project_ids = {str(candidate.get("project_id") or "") for candidate in candidates}
        if project_id:
            if any(pid != project_id for pid in project_ids):
                raise WBError(
                    "VALIDATION",
                    "候选不属于这个项目",
                    msg_code="err.CLIP_CANDIDATE_MISMATCH",
                )
        elif len(project_ids) > 1:
            raise WBError("VALIDATION", "候选不属于同一项目")
        target = nle.check_channel(channel)
        capabilities = nle.CHANNEL_CAPABILITIES[target]["capabilities"]
        if len(candidates) > 1 and not capabilities.get("multi_clip"):
            raise WBError(
                "VALIDATION",
                "当前通道不支持多段拼接，请改选 FCPXML / OTIO / Premiere XML",
                msg_code="err.NLE_MULTI_CLIP_UNSUPPORTED",
            )
        if order_mode == "timeline":
            candidates.sort(
                key=lambda candidate: (
                    int(candidate.get("start_ms") or 0),
                    int(candidate.get("end_ms") or 0),
                    str(candidate.get("id") or ""),
                )
            )
        target_project_id = project_id or str(candidates[0].get("project_id") or "")
        payload = {
            "project_id": target_project_id,
            "candidate_id": str(candidates[0].get("id") or ""),
            "candidate_ids": [str(candidate.get("id") or "") for candidate in candidates],
            "channel": target,
            "place_in_app": bool(place_in_app),
            "order_mode": order_mode,
        }
        return {
            "job": self.jobs.submit("clip.deliver", target_project_id, payload),
            "channel": target,
        }

    def _deliver_clip_file(self, candidate: dict[str, Any]) -> tuple[str, bool]:
        """降级包里放什么视频：优先这段已经导出的成片，没有就用源视频。

        返回 `(路径, 是否成片)`。成片是"按当前参数剪好、可能烧了字幕"的那一版；
        源视频是整段，长得多——所以降级包的说明里必须写清放的是哪一种。
        """
        candidate_id = str(candidate.get("id") or "")
        best = ""
        best_at = ""
        try:
            export_jobs = self.repo.job_list(
                limit=300, project_id=str(candidate.get("project_id") or "")
            )
        except RepoClosed:
            raise exit_conflict_error() from None
        for job in export_jobs:
            if str(job.get("type") or "") != "clip.export":
                continue
            body = job.get("payload") or {}
            if str(body.get("candidate_id") or "") != candidate_id:
                continue
            result = job.get("result") or {}
            path = str(result.get("path") or "")
            if not path or not Path(path).is_file():
                continue
            stamp = str(job.get("finished_at") or job.get("created_at") or "")
            if not best or stamp >= best_at:
                best, best_at = path, stamp
        if best:
            return best, True
        sources = [
            a
            for a in self.repo.asset_list(str(candidate.get("project_id") or ""))
            if a.get("kind") == "source"
        ]
        return (str(sources[0]["path"]) if sources else ""), False

    def _subtitle_file(self, project_id: str) -> str:
        """降级包里那份字幕。没有 srt 资产但有转录正文时现写一份。

        正文是转录段，不是某个具体文件：导入视频 + 自己补转录的项目磁盘上从来没
        存过 srt，这时让包缺字幕，用户还得回应用里再导一次。
        """
        subs = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "subtitle"]
        picks = [a for a in subs if str(a.get("path", "")).lower().endswith(".srt")] or subs
        for item in picks:
            path = Path(str(item.get("path") or ""))
            if path.is_file():
                return str(path)
        segments = list((self.repo.transcript_get(project_id) or {}).get("segments") or [])
        if not segments:
            return ""
        root = str((self.repo.project_get(project_id) or {}).get("root_dir") or "")
        if not root:
            return ""
        dest = unique_path(Path(root) / "transcript.srt")
        dest.parent.mkdir(parents=True, exist_ok=True)
        cleaned = []
        for segment in segments:
            text = nle.normalize_cue_text(str(segment.get("text") or ""))
            if not text:
                continue
            item = dict(segment)
            item["text"] = text
            cleaned.append(item)
        if not cleaned:
            return ""
        atomic_write_text(dest, format_srt(cleaned))
        return str(dest)

    def _deliver_files(self, candidate: dict[str, Any]) -> list[tuple[str, str]]:
        """降级包要装的文件：视频 + 字幕 + 封面。文案单独写，说明单独写。"""
        files: list[tuple[str, str]] = []
        clip_path, _is_export = self._deliver_clip_file(candidate)
        if clip_path:
            suffix = Path(clip_path).suffix or ".mp4"
            files.append((clip_path, "片段" + suffix))
        sub_path = self._subtitle_file(str(candidate.get("project_id") or ""))
        if sub_path:
            files.append((sub_path, nle.BUNDLE_SUBTITLE))
        cover = (candidate.get("copy") or {}).get("cover") or {}
        cover_path = str(cover.get("path") or "") if isinstance(cover, dict) else ""
        if cover_path and Path(cover_path).is_file():
            files.append((cover_path, "封面" + (Path(cover_path).suffix or ".jpg")))
        return files

    def _clip_deliver_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        channel = nle.check_channel(payload.get("channel") or "jianying")
        project_id = str(payload.get("project_id") or "")
        raw_ids = payload.get("candidate_ids")
        if raw_ids is None:
            raw_ids = [payload.get("candidate_id") or ""]
        candidate_ids = [str(item or "").strip() for item in raw_ids]
        candidate_ids = [cid for cid in candidate_ids if cid]
        candidates = [self._candidate_or_404(cid) for cid in candidate_ids]
        if not candidates:
            raise WBError("NOT_FOUND", "找不到这个切片候选")
        if not project_id:
            project_id = str(candidates[0].get("project_id") or "")
        candidate = candidates[0]
        project = self.repo.project_get(project_id) or {}
        sources = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"]
        if not sources:
            raise WBError("CONFLICT", "这个项目还没有源视频，先下载或导入")
        source = str(sources[0]["path"])
        if not Path(source).is_file():
            raise WBError(
                "NOT_FOUND",
                "源视频文件不在了",
                source,
                msg_code="err.SOURCE_VIDEO_MISSING",
            )

        start_ms = int(candidate.get("start_ms") or 0)
        end_ms = int(candidate.get("end_ms") or 0)

        def item_ranges(item: dict[str, Any]) -> list[dict[str, Any]]:
            return clip_ranges.normalize_ranges(
                item.get("ranges")
                or [
                    {
                        "start_ms": int(item.get("start_ms") or 0),
                        "end_ms": int(item.get("end_ms") or 0),
                    }
                ]
            )

        span = sum(clip_ranges.effective_duration_ms(item_ranges(item)) for item in candidates)
        project_title = str(project.get("title") or "项目")
        first_title = str(candidate.get("title") or "切片")
        if len(candidates) == 1:
            name = nle.safe_draft_name(f"{project_title}_{first_title}")
        else:
            name = nle.safe_draft_name(f"{project_title}_粗剪_{first_title}_等{len(candidates)}段")
        ctx.log(f"交付通道：{nle.CHANNEL_LABELS[channel]}")
        ctx.progress(0.1)

        info = self._ffmpeg.probe(source)
        width = int(getattr(info, "width", 0) or 0)
        height = int(getattr(info, "height", 0) or 0)
        duration_ms = int(getattr(info, "duration_ms", 0) or 0)
        fps = float(getattr(info, "fps", 0) or 0) or 30.0
        has_audio = bool(getattr(info, "has_audio", True))
        clips: list[dict[str, Any]] = []
        for item in candidates:
            title = str(item.get("title") or "")
            ranges = item_ranges(item)
            total = len(ranges)
            for index, row in enumerate(ranges):
                name_for_clip = title if total == 1 else f"{title} ({index + 1}/{total})"
                clips.append(
                    {
                        "name": name_for_clip,
                        "start_ms": int(row["start_ms"]),
                        "end_ms": int(row["end_ms"]),
                    }
                )
        notes: list[str] = []
        result: dict[str, Any] = {
            "channel": channel,
            "label": nle.CHANNEL_LABELS[channel],
            "candidate_id": str(candidate.get("id") or ""),
            "candidate_ids": [str(item.get("id") or "") for item in candidates],
            "order_mode": str(payload.get("order_mode") or "timeline"),
            "clip_count": len(clips),
            "start_ms": start_ms,
            "end_ms": end_ms,
            "subtitle_style_followed": False,
            "subtitle_path": "",
        }

        if channel == "jianying":
            content_tpl = nle.load_template(nle.DRAFT_CONTENT_TEMPLATE)
            meta_tpl = nle.load_template(nle.DRAFT_META_TEMPLATE)
            root = nle.find_jianying_root()
            placed = bool(root and payload.get("place_in_app"))
            base = (
                root if placed else Path(str(project.get("root_dir") or "")) / "export" / "jianying"
            )
            folder = unique_path(Path(str(base)) / name)
            transcript = self.repo.transcript_get(project_id) or {}
            subtitles = list(transcript.get("segments") or [])
            content = nle.jianying_document(
                content_tpl,
                name=folder.name,
                video_path=source,
                source_duration_ms=duration_ms,
                width=width,
                height=height,
                start_ms=start_ms,
                end_ms=end_ms,
                fps=fps,
                subtitles=subtitles,
                clips=clips,
            )
            ctx.progress(0.5)
            meta = nle.jianying_meta(
                meta_tpl,
                name=folder.name,
                folder=folder,
                created_ms=int(time.time() * 1000),
            )
            written = nle.write_jianying(folder, content, meta)
            if placed:
                notes.append(f"已放进剪映草稿箱：打开剪映就能看到「{folder.name}」")
            elif payload.get("place_in_app"):
                notes.append(
                    "没检测到剪映草稿箱，草稿放在本项目的 export/jianying 下，可手动拷进去"
                )
            else:
                notes.append("草稿放在本项目的 export/jianying 下，拷进剪映草稿箱即能打开")
            notes.append("字幕样式不跟随：草稿里的字幕用中性样式，进剪映后自己调一次")
            result.update(
                {
                    "path": written["dir"],
                    "dir": written["dir"],
                    "files": written["files"],
                    "bytes": written["bytes"],
                    "placed_in_app": placed,
                    "jianying_root": Path(str(root)).name if root else "",
                }
            )
        elif channel in ("fcpxml", "otio", "premiere_xml"):
            suffix = {
                "fcpxml": "_fcpxml.fcpxml",
                "premiere_xml": "_premiere_xml.xml",
                "otio": "_otio.otio",
            }[channel]
            out_dir = Path(str(project.get("root_dir") or "")) / "export" / "nle"
            segments = list((self.repo.transcript_get(project_id) or {}).get("segments") or [])
            if channel == "fcpxml":
                document = nle.fcpxml_document(
                    name=name,
                    video_path=source,
                    clips=clips,
                    width=width,
                    height=height,
                    fps=fps,
                    source_duration_ms=duration_ms,
                    has_audio=has_audio,
                )
            elif channel == "premiere_xml":
                document = nle.premiere_xml_document(
                    name=name,
                    video_path=source,
                    clips=clips,
                    width=width,
                    height=height,
                    fps=fps,
                    source_duration_ms=duration_ms,
                    has_audio=has_audio,
                )
            else:
                document = nle.otio_document(
                    name=name,
                    video_path=source,
                    clips=clips,
                    width=width,
                    height=height,
                    rate=fps,
                    source_duration_ms=duration_ms,
                    has_audio=has_audio,
                )
            srt_text = nle.build_aligned_srt(segments, clips)
            ctx.progress(0.5)
            created: set[Path] = set()
            with _NLE_EXPORT_LOCK:
                target, srt_path, created = reserve_output_pair(out_dir, name, suffix)
                if not srt_text:
                    srt_path.unlink(missing_ok=True)
                    created.discard(srt_path)
                try:
                    if channel == "fcpxml":
                        written = nle.write_fcpxml(target, document)
                    elif channel == "premiere_xml":
                        written = nle.write_premiere_xml(target, document)
                    else:
                        written = nle.write_otio(target, document)
                    created.add(Path(written["path"]))
                    if srt_text:
                        atomic_write_text(srt_path, srt_text)
                        created.add(srt_path)
                except BaseException:
                    for created_path in created:
                        try:
                            created_path.unlink()
                        except OSError:
                            pass
                    raise
            result.update(
                {
                    "path": written["path"],
                    "files": [written["path"]],
                    "bytes": int(written["bytes"]),
                }
            )
            if channel == "otio":
                notes.append(
                    "用达芬奇「文件 → 导入 → 时间线」选这个 .otio；素材按原路径引用，别挪源文件"
                )
            elif channel == "premiere_xml":
                notes.append("用 Premiere「文件 → 导入」选这个 .xml；素材按原路径引用，别挪源文件")
            else:
                notes.append(
                    "用达芬奇 / Premiere「导入」选这个 .fcpxml；素材按原路径引用，别挪源文件"
                )
            if srt_text:
                result["subtitle_path"] = str(srt_path)
                result["files"].append(str(srt_path))
                result["bytes"] = int(result["bytes"]) + int(srt_path.stat().st_size)
                notes.append("字幕样式不跟随，直接将伴生 .srt 拖入 NLE 字幕轨即可")
            else:
                notes.append("字幕样式不跟随：所选片段范围内没有可用字幕，未生成伴生 .srt")
        else:
            files = self._deliver_files(candidate)
            clip_path, is_export = self._deliver_clip_file(candidate)
            folder = unique_path(
                Path(str(project.get("root_dir") or "")) / "export" / "bundle" / name
            )
            copy = dict(candidate.get("copy") or {})
            copy_text = copywriter.render_text(copy) if hasattr(copywriter, "render_text") else ""
            if not copy_text:
                lines = [str(copy.get("title") or "").strip()]
                if str(copy.get("description") or "").strip():
                    lines.append("")
                    lines.append(str(copy.get("description")).strip())
                tags = copy.get("tags") or []
                if tags:
                    lines.append("")
                    lines.append("标签：" + " ".join("#" + str(t) for t in tags))
                copy_text = "\n".join([line for line in lines if line is not None]).strip()
            note_text = nle.bundle_notes(
                project_title=str(project.get("title") or "项目"),
                clip_title=str(candidate.get("title") or "切片"),
                start_ms=start_ms,
                end_ms=end_ms,
                files=[dest for _src, dest in files],
            )
            ctx.progress(0.5)
            written = nle.write_bundle(folder, files=files, notes=note_text, copy_text=copy_text)
            if not is_export:
                notes.append("这段还没导出成片，包里放的是整段源视频（时长比切片长）")
            notes.append("按包里的「导入说明.txt」拖进剪映/达芬奇即可；字幕样式不跟随")
            result.update(
                {
                    "path": written["dir"],
                    "dir": written["dir"],
                    "files": written["files"],
                    "bytes": written["bytes"],
                    "source_is_export": is_export,
                }
            )

        ctx.progress(0.9)
        self.repo.asset_upsert(
            project_id,
            "export",
            str(result["path"]),
            bytes=int(result.get("bytes") or 0),
            status="ready",
            duration_ms=span if channel in ("fcpxml", "otio", "premiere_xml") else 0,
        )
        self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "deliver"})
        for note in notes:
            ctx.log(note)
        result["notes"] = notes
        return result

    # ---------------------------------------------------------------- 竖屏

    def _project_root(self, project_id: str) -> Path:
        project = self.repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "找不到这个项目")
        return Path(str(project["root_dir"]))

    def _src_crop(self, project_id: str, source: str, *, log=None) -> dict[str, int] | None:
        """素材自带黑边要不要削。结果按"路径+大小+修改时间"缓存，探一次能用很多次。

        探测失败只是"不削"，不该拦住导出——所以任何异常都吞掉、记一行日志。
        缓存文件 `black_bars.json` 放在项目目录，删了会重新探。
        """
        ffmpeg_bin = self._ffmpeg.ffmpeg
        if not ffmpeg_bin:
            return None
        try:
            stat = Path(source).stat()
        except OSError:
            return None
        cache_path = self._project_root(project_id) / "black_bars.json"
        stamp = f"{Path(source).name}:{stat.st_size}:{int(stat.st_mtime)}"
        cached = _load_json(cache_path)
        if isinstance(cached, dict) and cached.get("stamp") == stamp:
            return reframe.crop_rect(cached.get("rect"))
        try:
            rect = reframe.detect_crop(source, ffmpeg_bin=ffmpeg_bin, duration_ms=3000)
        except Exception:  # noqa: BLE001 —— 探测失败不该挡住导出
            rect = None
        if rect and log:
            log(f"素材有黑边（{rect['w']}×{rect['h']}），已按内容区域裁切")
        _dump_json(cache_path, {"stamp": stamp, "rect": rect})
        return rect

    def _focus_path(self, project_id: str) -> Path:
        return self._project_root(project_id) / "focus.json"

    def _focus_subjects_path(self, project_id: str) -> Path:
        return self._project_root(project_id) / "focus.subjects.json"

    def _load_focus(self, project_id: str) -> list[dict[str, Any]]:
        return reframe.load_focus(self._focus_path(project_id))

    def _load_focus_state(self, project_id: str) -> dict[str, Any]:
        """多主体状态（各主体轨迹 + 切点）。切主体靠它重建，不必重跑检测。"""
        raw = _load_json(self._focus_subjects_path(project_id))
        return raw if isinstance(raw, dict) else {}

    def clip_focus(self, project_id: str = "") -> dict[str, Any]:
        """读跟随轨迹：检测出来的 + 手工点的，一起给界面画在时间轴上。"""
        root = self._project_root(project_id)
        path = self._focus_path(project_id)
        focus = reframe.load_focus(path)
        meta = _load_json(path)
        info = meta if isinstance(meta, dict) else {}
        state = self._load_focus_state(project_id)
        return {
            "project_id": project_id,
            "focus": focus,
            "detector": str(info.get("detector") or state.get("detector") or ""),
            "notes": info.get("notes") or state.get("notes") or [],
            "safe_area": reframe.safe_area(),
            "root": str(root),
            "subjects": state.get("subjects") or [],
            "subject": str(info.get("subject") or state.get("subject") or ""),
            "cuts": info.get("cuts") or state.get("cuts") or [],
            "enhance": bool(info.get("enhance", state.get("enhance", True))),
        }

    def clip_focus_save(
        self, project_id: str = "", focus: list[dict] = None, clear: bool = False
    ) -> dict[str, Any]:
        """手工关键帧：人工点的优先，检测出来的点保留（`manual=true` 标出来）。

        `clear=True` 是「删掉整条轨迹」——没有它就没法回到"没检测过"的状态，
        检测出来一条歪轨迹之后只能用新的覆盖，改不回去。
        """
        path = self._focus_path(project_id)
        if clear:
            try:
                path.unlink()
            except FileNotFoundError:
                pass
            self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "focus"})
            return {
                "project_id": project_id,
                "focus": [],
                "manual": 0,
                "cleared": True,
                "path": str(path),
            }
        points: list[dict[str, Any]] = []
        for item in focus or []:
            if not isinstance(item, dict):
                continue
            try:
                t_ms = max(0, int(item.get("t_ms") or 0))
            except (TypeError, ValueError):
                continue
            points.append({"t_ms": t_ms, "x": reframe.clamp_x(item.get("x")), "manual": True})
        points.sort(key=lambda point: point["t_ms"])
        old = _load_json(path)
        keep = old if isinstance(old, dict) else {}
        detected = [
            point
            for point in reframe.load_focus(path)
            if point.get("t_ms") not in {p["t_ms"] for p in points}
        ]
        merged = sorted(detected + points, key=lambda point: point["t_ms"])
        meta: dict[str, Any] = {
            "detector": keep.get("detector") or "manual",
            "notes": list(keep.get("notes") or []) + ["手工关键帧已保存"],
            "updated_at": db_now_iso(),
        }
        # 切点与主体要跟着走：只存点会把"别在切点插值"这条信息丢掉
        for key in ("cuts", "subject", "enhance"):
            if key in keep:
                meta[key] = keep[key]
        reframe.save_focus(path, merged, meta=meta)
        self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "focus"})
        return {
            "project_id": project_id,
            "focus": merged,
            "manual": len(points),
            "path": str(path),
        }

    def clip_focus_analyze(
        self, project_id: str = "", enhance: bool | None = None, subject: str = ""
    ) -> dict[str, Any]:
        self._project_root(project_id)
        sources = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"]
        if not sources:
            raise WBError("CONFLICT", "这个项目还没有源视频，先下载或导入再检测")
        job = self.jobs.submit(
            "clip.focus",
            project_id,
            {
                "project_id": project_id,
                "enhance": enhance,
                "subject": str(subject or ""),
            },
        )
        return {"job": job}

    def clip_focus_subject(self, project_id: str = "", subject: str = "") -> dict[str, Any]:
        """切换跟随对象：从 `focus.subjects.json` 里挑一条轨迹重建，不重跑检测。

        重跑一次的代价是整段抽帧（480 秒的片子约 1 分钟），而这里只是换一条已经算好的
        轨迹——用户点一下就该立刻换，不能让他等一分钟。
        """
        path = self._focus_path(project_id)
        state = self._load_focus_state(project_id)
        subjects = list(state.get("subjects") or [])
        if not subjects:
            raise WBError("CONFLICT", "还没做过多主体检测，先点「检测人脸」")
        chosen = str(subject or "")
        if not reframe.subject_by_id(subjects, chosen):
            if chosen:
                raise WBError("NOT_FOUND", "这个主体不在检测结果里", chosen)
            chosen = str(state.get("subject") or "") or reframe.pick_subject(subjects)
        span_ms = int(state.get("span_ms") or 0) or 1
        frame_width = int(state.get("frame_width") or reframe.WIDTH)
        cuts = [int(v) for v in (state.get("cuts") or [])]
        focus = reframe.rebuild_focus(
            subjects,
            subject_id=chosen,
            span_ms=span_ms,
            frame_width=frame_width,
            cuts=cuts,
        )
        if not focus:
            raise WBError("NOT_FOUND", "这条主体没有可用的轨迹", chosen)
        manual = [point for point in self._load_focus(project_id) if point.get("manual")]
        merged = reframe.merge_manual(focus, manual, span_ms=span_ms) if manual else focus
        found = reframe.subject_by_id(subjects, chosen) or {}
        notes = list(state.get("notes") or []) + [f"已换成跟{found.get('label') or chosen}"]
        reframe.save_focus(
            path,
            merged,
            meta={
                "detector": state.get("detector") or "haar",
                "notes": notes,
                "cuts": cuts,
                "subject": chosen,
                "enhance": bool(state.get("enhance", True)),
                "updated_at": db_now_iso(),
            },
        )
        state["subject"] = chosen
        self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "focus"})
        return {
            "project_id": project_id,
            "focus": merged,
            "subject": chosen,
            "label": str(found.get("label") or ""),
            "subjects": subjects,
            "cuts": cuts,
            "notes": notes,
            "path": str(path),
        }

    def _clip_focus_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        project_id = str(payload.get("project_id") or "")
        sources = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"]
        if not sources:
            raise WBError("CONFLICT", "这个项目还没有源视频")
        source = str(sources[0]["path"])
        info = self._ffmpeg.probe(source)
        duration_ms = int(getattr(info, "duration_ms", 0) or 0)
        width = int(getattr(info, "width", 0) or 0)
        enhance = payload.get("enhance")
        if enhance is None:
            enhance = bool(getattr(self.cfg.clip, "follow_enhance", True))
        enhance = bool(enhance)
        if enhance:
            ctx.log("开始检测人脸（每 0.5 秒一帧，多人画面会分别跟）")
        else:
            ctx.log("开始检测人脸（跟随增强已关闭，只跟最大那张脸）")
        result = reframe.detect_focus(
            source,
            start_ms=0,
            end_ms=duration_ms or 1,
            models_root=str(self.cfg.models_root),
            proxy=str(getattr(self.cfg.llm, "proxy", "") or ""),
            log=ctx.log,
            enhance=enhance,
            subject=str(payload.get("subject") or ""),
        )
        ctx.progress(0.7)
        span_ms = duration_ms or 1
        notes = list(result.get("notes") or [])
        subjects = list(result.get("subjects") or [])
        subject_id = str(result.get("subject") or "")
        cuts = [int(value) for value in (result.get("cuts") or [])]
        focus = list(result.get("focus") or [])
        vision_model = ""
        if enhance and len(subjects) >= 2:
            client, model = self._vision_client()
            if client is None:
                notes.append("没配 vision 模型，主体按出镜时长与脸的大小打分选")
            else:
                picked = reframe.vision_pick_subject(
                    client,
                    shots=result.get("thumbs") or [],
                    subjects=subjects,
                    model=model,
                    prompt=reframe.load_subject_prompt(),
                )
                if picked.get("subject"):
                    vision_model = model
                    if picked["subject"] != subject_id:
                        subject_id = str(picked["subject"])
                        focus = reframe.rebuild_focus(
                            subjects,
                            subject_id=subject_id,
                            span_ms=span_ms,
                            frame_width=max(1, width),
                            cuts=cuts,
                        )
                        label = (reframe.subject_by_id(subjects, subject_id) or {}).get("label")
                        notes.append(f"按画面判断该跟{label or subject_id}，已切换")
                    else:
                        notes.append("画面判断与自动打分一致")
                else:
                    notes.append("vision 没给出明确主体，沿用自动打分")
        ctx.progress(0.9)
        manual = [point for point in self._load_focus(project_id) if point.get("manual")]
        # 这里必须把 span_ms 传进去：merge_manual 的 span_ms 是必填关键字参数，
        # 漏了会在"有手工关键帧时再检测一次"这条路上直接 TypeError
        merged = reframe.merge_manual(focus, manual, span_ms=span_ms) if manual else focus
        path = self._focus_path(project_id)
        reframe.save_focus(
            path,
            merged,
            meta={
                "detector": result.get("detector") or "",
                "notes": notes,
                "cuts": cuts,
                "subject": subject_id,
                "enhance": enhance,
                "updated_at": db_now_iso(),
            },
        )
        _dump_json(
            self._focus_subjects_path(project_id),
            {
                "project_id": project_id,
                "enhance": enhance,
                "subject": subject_id,
                "cuts": cuts,
                "detector": result.get("detector") or "",
                "notes": notes,
                "span_ms": span_ms,
                "frame_width": width,
                "subjects": subjects,
                "vision_model": vision_model,
                "updated_at": db_now_iso(),
            },
        )
        self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "focus"})
        return {
            "project_id": project_id,
            "detector": result.get("detector"),
            "notes": notes,
            "points": len(merged),
            "manual": len(manual),
            "hits": result.get("hits"),
            "frames": result.get("frames"),
            "subjects": subjects,
            "subject": subject_id,
            "cuts": len(cuts),
            "enhance": enhance,
            "vision_model": vision_model,
            "path": str(path),
        }

    def _require_llm(self, task: str = "summary") -> ChatClient:
        client = self._llm_client(task)
        if not client.configured:
            raise WBError(
                "LLM_NOT_CONFIGURED",
                "还没有配置大模型",
                "在 设置 → AI 里填好 base_url / api_key / model 再来",
            )
        return client

    def _summary_frameset(self, ctx: JobContext, project_id: str) -> Any:
        """给总结抽一组画面帧；抽不出来就返回 None，整条总结照旧跑。

        **两条腿的优先级**：源视频在盘上且本地 ffmpeg 成功 -> 本地腿（零回归、不出网）；
        否则走服务端 videoshot 腿（需要 bvid 解 aid），服务端腿有磁盘缓存。两条都失败
        只记日志并返回 None——画面是加分项，不许让总结失败。

        **为什么失败不抛**：用户按下"生成总结"要的是文字稿，不是"因为 ffmpeg 抽帧失败所以
        这条视频不能总结"。

        **为什么本地腿每次重抽、服务端腿可缓存**：本地腿在项目 `frames/` 下开独占子目录、
        抽完只删那一个，不碰父目录的 `thumb.jpg`；服务端腿按 `cache_root/frames/<bvid>`
        共享缓存，写入原子替换，任务收尾绝不 rmtree 共享目录（并发采集会互删）。
        """
        cfg = self.cfg.collect.frames
        if not bool(getattr(cfg, "enabled", False)):
            ctx.log("画面帧已关（设置 → 采集 → 截帧），这次不附画面")
            return None
        project = self.repo.project_get(project_id) or {}
        sources = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"]
        local_error = ""
        if sources:
            source = str(sources[0]["path"])
            duration_ms = int(sources[0].get("duration_ms") or 0)
            out_dir = Path(str(project.get("root_dir") or "")) / "frames"
            try:
                ctx.progress(0.03, "抽画面帧")
                frameset = frames_core.collect(
                    self._ffmpeg,
                    source,
                    cfg,
                    out_dir=out_dir,
                    duration_ms=duration_ms,
                    progress=ctx.log,
                )
            except frames_core.FrameError as exc:
                local_error = str(exc)
                ctx.log(f"本地抽帧失败，改用服务端抽帧：{exc}")
            except Exception as exc:  # noqa: BLE001 - 画面腿任何异常都只降级
                local_error = str(exc)
                ctx.log(f"本地抽帧失败，改用服务端抽帧：{exc}")
            else:
                for note in frameset.notes:
                    ctx.log(f"画面：{note}")
                return frameset
        else:
            # 不走 self._source_file：那句文案是给封面写的（"封面抽不了帧"），
            # 从这里冒出去会让用户以为总结因为封面失败。
            local_error = "这个项目还没有源视频，先下载或导入"

        bvid = str(project.get("bvid") or "").strip()
        if not bvid:
            ctx.log(f"未附画面：{local_error}；服务端抽帧缺少 bvid")
            return None
        aid = project.get("aid")
        if not aid:
            try:
                resolution = self._resolver.resolve(bvid)
                items = list(getattr(resolution, "items", []) or [])
                aid = getattr(items[0], "aid", None) if items else None
            except Exception as exc:  # noqa: BLE001 - 解析失败也只降级
                ctx.log(f"未附画面：{local_error}；服务端抽帧 bvid 解析 aid 失败：{exc}")
                return None
        if not aid:
            ctx.log(f"未附画面：{local_error}；服务端抽帧没有解析出 aid")
            return None
        cache_dir = Path(str(self.cfg.cache_root)) / "frames" / bvid
        try:
            ctx.progress(0.03, "抽画面帧")
            frameset = frames_core.collect_from_api(
                self._gateway,
                frames_core.fetch_sprite,
                aid,
                cfg,
                cache_dir=cache_dir,
                progress=ctx.log,
            )
        except frames_core.FrameError as exc:
            ctx.log(f"未附画面：{local_error}；服务端抽帧失败：{exc}")
            return None
        except Exception as exc:  # noqa: BLE001 - 服务端腿任何异常都只降级
            ctx.log(f"未附画面：{local_error}；服务端抽帧失败：{exc}")
            return None
        for note in frameset.notes:
            ctx.log(f"画面：{note}")
        return frameset

    def _danmaku_payload(
        self, parsed: list[tuple[float, str]], project: dict[str, Any]
    ) -> dict[str, Any]:
        cfg = self.cfg.collect.danmaku
        try:
            cid = int(project.get("cid") or 0)
        except (TypeError, ValueError):
            cid = 0
        return danmaku_core.build_payload(
            parsed,
            cid=cid,
            bvid=str(project.get("bvid") or ""),
            hot_items=int(getattr(cfg, "hot_items", 200) or 200),
            sample_items=int(getattr(cfg, "sample_items", 200) or 200),
            max_items=int(getattr(cfg, "max_items", 800) or 800),
        )

    def _store_danmaku_cache(self, ctx: JobContext, root: str, payload: dict[str, Any]) -> None:
        if not root:
            return
        try:
            danmaku_core.write_cache(root, payload)
        except OSError as exc:
            # 缓存只是加速下一次；写不进去不影响本次已经拿到的弹幕。
            ctx.log(f"弹幕缓存写入失败（不影响本次总结）：{exc}")

    def _summary_danmaku(self, ctx: JobContext, project: dict[str, Any]) -> list[str] | None:
        """自动弹幕：缓存 > 同目录 XML > 公网抓取；任何失败都只记日志并返回 None。"""
        root = str(project.get("root_dir") or "")
        cached = danmaku_core.read_cache(root) if root else None
        if cached:
            items = list(cached.get("items") or [])
            ctx.log(f"已复用本地缓存弹幕 {len(items)} 条")
            return items
        local_items = danmaku_core.read_local_xml(root) if root else []
        if local_items:
            payload = self._danmaku_payload(local_items, project)
            self._store_danmaku_cache(ctx, root, payload)
            ctx.log(f"已从同目录弹幕文件解析 {len(payload['items'])} 条弹幕")
            return list(payload["items"])
        try:
            cid = int(project.get("cid") or 0)
        except (TypeError, ValueError):
            cid = 0
        if not cid:
            ctx.log("未附弹幕：本地视频无 B 站弹幕")
            return None
        try:
            client = self._gateway.client()
            raw = client.get_bytes(danmaku_core.DANMAKU_XML_URL, {"oid": cid})
        except Exception as exc:  # noqa: BLE001 - 弹幕是佐料，抓不到就只降级
            ctx.log(f"弹幕拉取失败，已仅用字幕继续：{exc}")
            return None
        parsed = danmaku_core.parse_bytes(raw)
        if not parsed:
            ctx.log("未附弹幕：该视频没有弹幕或弹幕解析为空")
            return None
        payload = self._danmaku_payload(parsed, project)
        self._store_danmaku_cache(ctx, root, payload)
        ctx.log(
            f"已自动附带 {len(payload['items'])} 条弹幕"
            f"（高频 {payload['hot']} + 时间轴 {payload['sampled']}）"
        )
        return list(payload["items"])

    def _summary_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        project_id = str(payload.get("project_id") or "")
        project = self.repo.project_get(project_id)
        if not project:
            raise WBError("NOT_FOUND", "找不到这个项目")
        row = self.repo.transcript_get(project_id)
        segments = (row or {}).get("segments") or []
        if not segments:
            raise WBError("CONFLICT", "这条视频还没有字幕", msg_code="err.TRANSCRIPT_REQUIRED")
        client = self._llm_client_for(
            str(payload.get("provider") or ""),
            task="summary",
            model=str(payload.get("model") or ""),
        )
        if not client.configured:
            raise WBError(
                "LLM_NOT_CONFIGURED", "还没有配置大模型", msg_code="err.LLM_NOT_CONFIGURED"
            )
        # job 重放读到的 role 是**已落库**的历史值，不是这次的选择 → 按合同算 fallback：
        # 退役就回落默认角色，并把原因写进任务日志（入口算出的说明随 payload 带过来）。
        role, notice = summarizer.resolve_role(
            "", str(payload.get("role") or "") or self.cfg.llm.role
        )
        notice = str(payload.get("role_notice") or "") or notice
        if notice:
            ctx.log(notice)
        # 语言只解析一次：日志、跑总结、落 md 三处必须说的是同一件事，各自再算一遍
        # 就会出现"日志说英文、正文是中文"这种没法查的分歧。
        resolved_lang = summarizer.resolve_summary_language(
            str(payload.get("summary_language") or ""),
            self.cfg,
            transcript_language=str((row or {}).get("language") or ""),
            segments=segments,
        )
        ctx.log(f"用 {client.model} 生成总结（角色：{role}）")
        if resolved_lang == "en-US":
            ctx.log("总结语言：英文")
        # extra_prompt 的 None/False 之别在 jobs payload 里保着，交给 summarizer 自己
        # 按配置兜（见 core/summarizer.py 的 extra_prompt_on），这里不预折成 bool。
        want_extra = payload.get("extra_prompt")
        # 画面帧是加分项：抽不出来就是 None，总结照跑（失败原因已经在 ctx.log 里）。
        # 放在分支之前，是因为 refine 也要重抽一次——理由见 summarizer.refine 的 docstring。
        frameset = self._summary_frameset(ctx, project_id)
        # 素材来源跟着项目走（本机 ASR / B站 AI 字幕 / B站人工字幕 / 用户 srt），
        # 它决定提示词里那句「素材类型／可信度」怎么写。判据只有一处：
        # core/summary_source.py，这里不自己判。
        origin = summary_source_mod.origin_of(project)
        # 弹幕是"观众反应"：旧调用显式给的列表优先（向后兼容），否则按开关自动取。
        auto_danmaku: list[str] | None = None
        if str(payload.get("kind")) != "refine":
            supplied = [str(item) for item in (payload.get("danmaku") or []) if str(item).strip()]
            if supplied:
                auto_danmaku = supplied[:400]
                ctx.log(f"附带你提供的 {len(auto_danmaku)} 条弹幕")
            else:
                wanted = payload.get("use_danmaku")
                if wanted is None:
                    wanted = bool(getattr(self.cfg.collect.danmaku, "enabled", False))
                if wanted:
                    auto_danmaku = self._summary_danmaku(ctx, project)
                else:
                    ctx.log("未附弹幕：已关闭自动弹幕")

        if str(payload.get("kind")) == "refine":
            previous = self.repo.summary_get(str(payload.get("previous_id") or ""))
            if not previous:
                raise WBError("CONFLICT", "上一版总结不见了，重新生成一次")
            ctx.log(
                f"按你的要求改第 {previous.get('version')} 版："
                f"{str(payload.get('requirement') or '')[:40]}"
            )
            result = summarizer.refine(
                _bundle_project(project),
                segments,
                dict(previous.get("content") or {}),
                str(payload.get("requirement") or ""),
                client=client,
                cfg=self.cfg,
                ctx=ctx,
                role=role,
                model=client.model,
                cache=self.notes,
                task_key=project_id,
                extra_prompt=want_extra,
                frameset=frameset,
                origin=origin,
                summary_language=resolved_lang,
            )
        else:
            result = summarizer.run(
                _bundle_project(project),
                segments,
                client=client,
                cfg=self.cfg,
                ctx=ctx,
                role=role,
                danmaku=auto_danmaku,
                model=client.model,
                cache=self.notes,
                task_key=project_id,
                extra_prompt=want_extra,
                frameset=frameset,
                origin=origin,
                summary_language=resolved_lang,
            )
        ctx.check_cancel()
        content = dict(result["summary"])
        # 语言记在这份 content 上，而不是记在副本返回的 summary 里（那是 parity 的逐键
        # 对账对象，多一个键就不是同一个形状）。导出时 to_markdown / note_export 都从
        # 这里取；历史行没有这个键 ⇒ 仍然按中文导出，逐字节不变。
        if resolved_lang == "en-US":
            content["output_language"] = "en-US"
        saved = self.repo.summary_insert(
            project_id,
            content=content,
            content_md=summarizer.to_markdown(content),
            role=str(result.get("role") or role),
            model=str(result.get("model") or client.model),
            usage=result.get("usage") or {},
            status="ready",
        )
        self._write_summary_files(project_id, saved)
        stage = str(project.get("stage") or "new")
        # 只在"还没走到后面"时推进阶段：已经切过片的项目，重出一版总结不该把它
        # 打回 summarized——那会让切片台的数据看起来"还没做"。
        if stage in ("new", "downloaded", "subtitle", "transcribed"):
            self.repo.project_update(project_id, stage="summarized")
        self.events.emit_now("library.changed", {"project_id": project_id, "reason": "summary"})
        return {
            "summary_id": saved.get("id"),
            "version": saved.get("version"),
            "role": result.get("role"),
            "model": result.get("model"),
            "chars": saved.get("chars"),
            "one_line": content.get("one_line", ""),
            "calls": result.get("calls"),
            "notes": result.get("notes") or [],
        }

    def _write_summary_files(self, project_id: str, row: dict[str, Any]) -> list[str]:
        """把一版总结落成 ``summary.json`` + ``summary.md`` 并登记成资产。

        两个文件都写：``.json`` 给程序和版本恢复用，``.md`` 给人看/贴到别处用。
        只写一个的话，用户要么没法直接读，要么下次改版得从 md 反解结构。
        """
        project = self.repo.project_get(project_id) or {}
        root = Path(str(project.get("root_dir") or ""))
        if not str(root):
            return []
        json_path = root / "summary.json"
        md_path = root / "summary.md"
        payload = dict(row.get("content") or {})
        payload.setdefault("version", row.get("version"))
        payload.setdefault("model", row.get("model"))
        payload.setdefault("role", row.get("role"))
        # 版本另存一份，避免"再出一版把上一版覆盖掉"——磁盘上只有最新版是有意的，
        # 历史在库里；但每次覆盖前先把旧文件留个档，用户手动翻找时不至于全丢。
        history = root / "summary.v{}.json".format(int(row.get("version") or 1))
        try:
            root.mkdir(parents=True, exist_ok=True)
            json_path.write_text(
                json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
            )
            md_path.write_text(str(row.get("content_md") or ""), encoding="utf-8")
            history.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        except OSError as exc:
            raise WBError("IO", "总结写入失败", str(exc)) from exc
        paths = [str(md_path), str(json_path)]
        for path in (md_path, json_path):
            self.repo.asset_upsert(
                project_id,
                "summary",
                str(path),
                bytes=path.stat().st_size if path.exists() else None,
            )
        return paths

    def _cuda_install_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        """旧 job 名的转发壳，实际跑 ``_runtime_install_job``。

        ``cuda.install`` 这个 job 类型仍在 ``jobs.register`` 里，是因为已经排进队列的
        老作业（升级瞬间还没跑完的那种）还要能被认领执行。
        """
        return self._runtime_install_job(ctx, payload)

    def _runtime_install_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        """下载并安装 CrispASR 推理底座。**装完不改用户的 device 设置。**

        旧实现装完 CUDA 会把 ``transcribe.device`` 拨到 ``cuda``——因为那时不拨就等于
        装了不用。现在不需要：``device="auto"`` 已经表示「能加速就加速」，底座就绪后
        下一次转录自己会挑 Vulkan 变体。**替用户改一个他没动过的设置，是最难查的
        那类「我没动过它自己变了」。**
        """
        wanted = str(payload.get("variant") or "auto")

        def progress(ratio: float, text: str) -> None:
            ctx.progress(max(0.01, min(0.99, ratio)), stage=text)

        try:
            result = crispasr_runtime_mod.install_runtime(
                self.cfg.models_root,
                wanted,
                progress=progress,
                cancel=ctx.should_cancel,
            )
        finally:
            # **装完/装坏都必须清硬件缓存。** ``detect_asr_hardware`` 的读数里
            # ``gpu_name`` / ``cuda_ready`` 都来自装完之后的探活；不清缓存，前端重启
            # 前一直看到装之前那份「尚未安装底座」。
            #
            # 放在 ``finally`` 里而不是「成功之后」：失败路径同样会改动盘上状态
            # （下了一半的变体目录、探活失败写进 state 的熔断标志），而失败恰恰是
            # 用户最需要看到真实读数的时候——缓存留着旧值，界面就会继续报「尚未安装」，
            # 用户重试时看不出这次到底动没动。
            resources_mod.invalidate_hardware_cache(self.cfg.models_root)
        if not result.get("ok"):
            # **错误原因不在 ``reason`` 里。** ``install_runtime`` 的返回字典没有这个键：
            # 真原因在 ``fallback_reason``（vulkan 装好但探活失败、已降级到 CPU）或
            # ``probe.error``（这个变体压根没装成）。只读 ``reason`` 会让每一种失败都
            # 显示同一句「推理底座安装失败」，用户拿不到任何可行动信息。
            probe = dict(result.get("probe") or {})
            reason = str(
                result.get("reason")
                or result.get("fallback_reason")
                or probe.get("error")
                or "推理底座安装失败"
            ).strip()
            raise WBError("DEPENDENCY_MISSING", reason)
        ctx.progress(1.0, stage="推理底座就绪")
        return {
            "variant": str(result.get("variant") or ""),
            "active_variant": str(result.get("active_variant") or ""),
            "fallback_from": str(result.get("fallback_from") or ""),
            "probe": dict(result.get("probe") or {}),
        }

    def _model_download_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        """下载模型，**并顺带把推理底座装上**（若还没装）。

        为什么串在一起：底座是模型能跑起来的前提，而首启向导里已经没有独立的
        「安装底座」一步了。分成两个 job 意味着用户点「下载模型」之后还得再点一次
        「安装底座」才能用——那正是 D4.2 Q3=2A 要消掉的那一步。

        进度切分：``0.01→0.15`` 底座（36.4 MB，通常比模型快一个数量级），
        ``0.15→0.99`` 模型。底座**失败不致命**：模型先下完，用户之后可以单独装
        底座；反过来让整条 job 失败等于把已经下好的 2.4 GB 白扔。
        """
        name = str(payload.get("name") or self.cfg.transcribe.model or models_mod.DEFAULT_MODEL)
        found = models_mod.spec(name)
        runtime_note = ""
        runtime_result: dict[str, Any] = {}
        if not bool(self._runtime_status().get("ready")):
            try:
                runtime_result = crispasr_runtime_mod.install_runtime(
                    self.cfg.models_root,
                    "auto",
                    progress=lambda ratio, text: ctx.progress(
                        0.01 + 0.14 * max(0.0, min(1.0, ratio)), stage=text
                    ),
                    cancel=ctx.should_cancel,
                )
                if not runtime_result.get("ok"):
                    runtime_note = str(runtime_result.get("reason") or "推理底座安装失败")
            except Exception as exc:  # noqa: BLE001 —— 底座失败不该拖垮模型下载
                runtime_note = f"推理底座安装失败：{exc}"
            # 底座装完（或尝试过）就清一次硬件缓存：成功时让界面立刻看到「就绪」，
            # 失败时也让它别继续展示装之前那份可能已过期的读数。
            resources_mod.invalidate_hardware_cache(self.cfg.models_root)

        def progress(ratio: float, text: str) -> None:
            ctx.progress(0.15 + 0.84 * max(0.0, min(1.0, ratio)), stage=text)

        result = models_mod.download(
            self.cfg.models_root,
            found.name,
            model_mirror=str(self.cfg.transcribe.model_mirror or "mirror"),
            progress=progress,
            # models.download 里的是"轮询线程"的取消；job 层的取消标志直接传进去
            cancel=ctx.should_cancel,
        )
        ctx.progress(1.0, stage="模型就绪")
        if runtime_note:
            # 挂在结果里而不是抛异常：模型已经下好了，用户该看到的是「模型好了，
            # 但底座没装上」这一句可行动的话，而不是一条失败。
            result = dict(result)
            result["runtime_note"] = runtime_note
        return result

    # ------------------------------------------------------- 文件

    # ------------------------------------------------------- 合并

    def merge_sources(self, project_id: str = "", query: str = "") -> dict[str, Any]:
        """可加进合并的来源：切片台的成片 + 素材库的源视频。

        本地文件不在这里列——那是系统选择框的事（`fs.pick` 拿到的路径直接进预检）。
        两个列表都带时长与体积，界面不用为了显示一行去逐个 probe。
        """
        needle = str(query or "").strip().lower()
        projects = self.repo.project_list(limit=500)
        if project_id:
            projects = [p for p in projects if p.get("id") == project_id]
        clips: list[dict[str, Any]] = []
        library: list[dict[str, Any]] = []
        for project in projects:
            title = str(project.get("title") or "")
            for asset in self.repo.asset_list(str(project.get("id"))):
                kind = str(asset.get("kind") or "")
                if kind not in ("export", "source"):
                    continue
                path = str(asset.get("path") or "")
                if not path:
                    continue
                name = Path(path).name
                if needle and needle not in name.lower() and needle not in title.lower():
                    continue
                row = {
                    "path": path,
                    "name": name,
                    "project_id": project.get("id"),
                    "project_title": title,
                    "bytes": int(asset.get("bytes") or 0),
                    "duration_ms": int(asset.get("duration_ms") or 0),
                    "exists": Path(path).is_file(),
                    "origin": "clip" if kind == "export" else "library",
                }
                (clips if kind == "export" else library).append(row)
        clips.sort(key=lambda r: (r["project_title"], r["name"]))
        library.sort(key=lambda r: (r["project_title"], r["name"]))
        return {"clips": clips, "library": library, "total": len(clips) + len(library)}

    def merge_preflight(
        self,
        paths: list[str] | None = None,
        width: int = 0,
        height: int = 0,
        fps: float = 0.0,
    ) -> dict[str, Any]:
        """预检 + 两种模式的估算 + 默认可写路径。

        探测失败的文件**留在表里带错误**，不踢掉：用户得看见是哪一条坏。
        """
        wanted = [str(p) for p in (paths or []) if str(p or "").strip()]
        if not wanted:
            raise WBError("VALIDATION", "先往列表里加片段", msg_code="err.MERGE_LIST_EMPTY")
        result = merger.preflight(self._ffmpeg, wanted, width=width, height=height, fps=fps)
        usable = [i for i in result["items"] if i.get("ok")]
        out_dir = merger.default_output_dir(
            str(Path(usable[0]["path"]).parent) if usable else "", self.cfg.media_root
        )
        return {
            **result,
            "estimate": {
                "quick": merger.estimate(result, "quick"),
                "precise": merger.estimate(result, "precise"),
            },
            "output": {
                "dir": str(out_dir),
                "name": merger.output_name(usable),
            },
        }

    def merge_start(
        self,
        paths: list[str] | None = None,
        mode: str = "quick",
        out_dir: str = "",
        out_name: str = "",
        width: int = 0,
        height: int = 0,
        fps: float = 0.0,
    ) -> dict[str, Any]:
        """提交一次合并。

        **快速拼接在提交前就把关**：规格不一致直接 `CONFLICT` 并把差异写进 detail，
        不让一个注定失败的命令跑起来再失败——那会白占一次任务、还留下半成品。
        """
        wanted = [str(p) for p in (paths or []) if str(p or "").strip()]
        if not wanted:
            raise WBError("VALIDATION", "先往列表里加片段", msg_code="err.MERGE_LIST_EMPTY")
        if mode not in ("auto", "quick", "precise"):
            raise WBError("VALIDATION", "拼接模式只能是 auto / quick / precise")

        result = merger.preflight(self._ffmpeg, wanted, width=width, height=height, fps=fps)
        usable = [i for i in result["items"] if i.get("ok")]
        # 预检里的"能不能快速拼接"只对 quick 是把关；precise 存在的意义就是兜住不一致，
        # auto 则先用 precise 规则拦住缺失/坏文件，再按 can_quick 自动选 quick 或 precise。
        # 缺失/坏文件在所有模式下都拦——绝不能静默丢段只合并可用子集。
        if mode == "auto":
            reason = merger.block_reason(result, "precise")
            if len(usable) < 2 or reason:
                raise WBError(
                    "CONFLICT",
                    reason or "至少要两个可用片段才能拼接",
                    json.dumps(result.get("differences") or [], ensure_ascii=False),
                )
            resolved_mode = "quick" if result.get("can_quick") else "precise"
        else:
            reason = merger.block_reason(result, "quick" if mode == "quick" else "precise")
            if len(usable) < 2 or reason:
                raise WBError(
                    "CONFLICT",
                    reason or "至少要两个可用片段才能拼接",
                    json.dumps(result.get("differences") or [], ensure_ascii=False),
                )
            resolved_mode = mode

        # 留空 = 走默认目录（第一个可用源文件父目录下的 `merge/`），自动建；
        # 非空 = 用户手选的目录，必须过 `_resolve_manual_out_dir` 的四条判据。
        # 默认目录也建出来：`ensure_free_space` 会往上找已存在祖先，但 ffmpeg 自己
        # 不会建父目录，不先建的话快速拼接会在收尾时才失败。
        if str(out_dir or "").strip():
            directory = self._resolve_manual_out_dir(out_dir)
        else:
            directory = merger.default_output_dir(
                str(Path(usable[0]["path"]).parent), self.cfg.media_root
            )
            try:
                directory.mkdir(parents=True, exist_ok=True)
            except OSError as exc:
                raise WBError("IO", "输出目录建不出来", str(exc)) from exc
        suffix = "_quick" if resolved_mode == "quick" else "_precise"
        name = out_name.strip() or merger.output_name(usable, suffix=suffix)
        if not name.lower().endswith(".mp4"):
            name = f"{name}.mp4"
        target = unique_path(directory / sanitize_name(name, max_len=120))

        estimate = merger.estimate(result, resolved_mode)
        # 守卫在提交前：不足就直接拒，不留半成品。估不准是常态，宁可略高。
        # `OSError` 必须转成 `IO`：盘符不存在时 `shutil.disk_usage` 抛的是
        # `FileNotFoundError`，不接住就会经 RPC 变成 INTERNAL，用户看到"内部错误"
        # 却不知道该去改哪个路径。
        # 精确合并会先在 cache_root 下铺 N 个中间 .ts 再拼成 .mp4：同一块盘上
        # 中间文件和成片会短暂共存，所以按一块盘 2.5 倍算；跨盘时两块各自独立
        # 存放，每块 1.5 倍就够。anchor 就是盘符，路径不存在也能取到。
        estimated = int(estimate.get("size_bytes") or 0)
        same_volume = (
            Path(str(directory)).resolve().anchor.casefold()
            == Path(str(self.cfg.cache_root)).resolve().anchor.casefold()
        )
        try:
            ensure_free_space(
                str(directory),
                int(estimated * (2.5 if same_volume else 1.5)) + 2 * 1024**3,
            )
        except OSError as exc:
            raise WBError("IO", "输出目录不可写", str(exc)) from exc
        if not same_volume:
            try:
                ensure_free_space(
                    str(self.cfg.cache_root),
                    int(estimated * 1.5) + 2 * 1024**3,
                )
            except OSError as exc:
                raise WBError("IO", "缓存目录空间不足", str(exc)) from exc

        record = self.repo.merge_insert(
            items=[i.get("path") for i in usable],
            mode=resolved_mode,
            preflight={
                "differences": result.get("differences") or [],
                "target": result.get("target") or {},
                "total_ms": result.get("total_ms") or 0,
                "count": result.get("count") or 0,
            },
            project_id=None,
            status="running",
            output_path=str(target),
        )
        payload = {
            "merge_id": record.get("id"),
            "paths": [i.get("path") for i in usable],
            "items": [
                {
                    "path": i.get("path"),
                    "has_audio": bool(i.get("has_audio")),
                    "duration_ms": int(i.get("duration_ms") or 0),
                }
                for i in usable
            ],
            "dest": str(target),
            "expected_ms": int(result.get("total_ms") or 0),
            "target": result.get("target") or {},
            "mode": resolved_mode,
            "requested_mode": mode,
        }
        job = self.jobs.submit("merge.run", None, payload)
        return {
            "job": job,
            "merge_id": record.get("id"),
            "output": str(target),
            "name": target.name,
            "count": len(usable),
            "expected_ms": payload["expected_ms"],
            "estimate": estimate,
            "mode": resolved_mode,
            "requested_mode": mode,
        }

    def merge_list(self) -> dict[str, Any]:
        """合并历史（界面在 P4-04 用；先给验收一个能读的入口）。"""
        rows = self.repo.merge_list(limit=50)
        for row in rows:
            path = str(row.get("output_path") or "")
            row["exists"] = bool(path) and Path(path).is_file()
            row["name"] = Path(path).name if path else ""
            row["bytes"] = Path(path).stat().st_size if row["exists"] else 0
        return {"items": rows, "total": len(rows)}

    def merge_reveal_output(self, merge_id: str = "") -> dict[str, Any]:
        """打开某次合并的成片所在目录。

        **只认 `merge_id`。** 授权来源是库里的 `wb_merge.output_path`，不是页面
        递上来的路径——`fs.reveal` 的白名单是故意收紧的（防止页面探测本机目录），
        这里不能为了一个"打开文件夹"就把它放开。

        快速拼接失败转精确时成片名会变（`_precise` 后缀），但
        `repo.merge_update` 同步更新了 `output_path`，所以这里读到的永远是
        最终那一个。
        """
        wanted = str(merge_id or "").strip()
        if not wanted:
            raise WBError("VALIDATION", "要先有一次合并")
        row = self.repo.merge_get(wanted)
        if not row:
            raise WBError("NOT_FOUND", "找不到这次合并记录", wanted)
        output = str(row.get("output_path") or "").strip()
        if not output:
            raise WBError("NOT_FOUND", "这次合并没有记录成片路径", wanted)
        target = Path(output)
        if target.is_file():
            folder = target.parent
        elif target.parent.is_dir():
            # 成片被用户挪走/删掉了：父目录还在就打开父目录，比报"找不到"有用
            folder = target.parent
        else:
            raise WBError("NOT_FOUND", "成片和它所在的目录都不在了", str(target))
        try:
            if os.name == "nt":
                os.startfile(str(folder))  # noqa: S606 - 本机 GUI 应用，路径来自库
            else:  # pragma: no cover - 非目标平台
                opener = shutil.which("open") or shutil.which("xdg-open")
                if not opener:
                    raise WBError("UNSUPPORTED", "这个系统没有可用的打开方式")
                subprocess.Popen([opener, str(folder)])  # noqa: S603
        except OSError as exc:
            raise WBError("PROCESS_FAILED", "无法打开资源管理器", str(exc)) from exc
        return {"path": str(folder)}

    # ------------------------------------------------------------------
    # 自定义处理模式（新建任务页）
    # ------------------------------------------------------------------

    def task_mode_list(self) -> dict[str, Any]:
        """处理模式清单：内置 + 自定义 + 可选模块目录 + 分组 + 总结角色 + 样式/模型/引擎。"""
        engine_labels = {
            "auto": "自动路由",
            "whisper": "Whisper",
            "parakeet": "Parakeet",
            "qwen3-asr": "Qwen3-ASR",
        }
        return {
            "modes": task_modes_mod.all_modes(self.cfg.app.task_modes),
            "active_id": self.cfg.app.active_task_mode,
            "modules": task_modes_mod.modules_view(),
            "groups": task_modes_mod.groups_view(),
            "roles": summarizer.roles_view(),
            "styles": [
                {"id": str(s.get("id") or ""), "name": str(s.get("name") or "")}
                for s in self.style_list()
            ],
            "models": [
                {
                    "id": str(m.get("spec") or ""),
                    "label": (
                        f"{m.get('provider_name') or m.get('provider') or ''}"
                        f" / {m.get('model') or ''}"
                    ).strip(" /"),
                }
                for m in (self.summary_models().get("items") or [])
            ],
            "engines": [
                {"id": name, "label": engine_labels.get(name, name)} for name in ASR_ENGINES
            ],
            "export_presets": clip_presets.all_presets(self.cfg.clip.export_presets),
        }

    # ------------------------------------------------- 切片导出规格预设（v3）

    def clip_export_preset_list(self) -> dict[str, Any]:
        """内置（只读）+ 自定义导出规格预设。"""
        return {"presets": clip_presets.all_presets(self.cfg.clip.export_presets)}

    def clip_export_preset_save(
        self,
        id: str = "",
        name: str = "",
        desc: str = "",
        config: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """保存自定义导出规格预设：名称非空且唯一，18 项字段严格校验。"""
        clean_name = str(name or "").strip()
        if not clean_name:
            raise WBError("VALIDATION", "导出预设必须有名称")
        if len(clean_name) > 40:
            raise WBError("VALIDATION", "导出预设名称最多 40 个字符")
        clean_config = clip_presets.normalize_preset_config(
            config if config is not None else {}, strict=True
        )
        wanted = str(id or "").strip()
        if wanted and wanted in clip_presets.BUILTIN_CLIP_EXPORT_PRESET_IDS:
            raise WBError("VALIDATION", "内置导出预设只读，不能覆盖")
        items = [dict(item) for item in self.cfg.clip.export_presets if isinstance(item, dict)]
        target_id = wanted
        if not target_id:
            taken = {str(item.get("id") or "").strip() for item in items}
            taken |= set(clip_presets.BUILTIN_CLIP_EXPORT_PRESET_IDS)
            target_id = clip_presets.new_preset_id()
            while target_id in taken:
                target_id = clip_presets.new_preset_id()
        builtin_names = {
            str(item.get("name") or "").strip() for item in clip_presets.BUILTIN_CLIP_EXPORT_PRESETS
        }
        if clean_name in builtin_names:
            raise WBError("VALIDATION", f"已有同名导出预设：{clean_name}")
        for item in items:
            if str(item.get("id") or "").strip() == target_id:
                continue
            if str(item.get("name") or "").strip() == clean_name:
                raise WBError("VALIDATION", f"已有同名导出预设：{clean_name}")
        saved = {
            "id": target_id,
            "name": clean_name,
            "desc": str(desc or "").strip(),
            "builtin": False,
            "config": clean_config,
        }
        replaced = False
        for index, item in enumerate(items):
            if str(item.get("id") or "").strip() == target_id:
                items[index] = saved
                replaced = True
                break
        if not replaced:
            items.append(saved)
        self.cfg.clip.export_presets = clip_presets.validate_custom_presets(items)
        self.cfg.save()
        return {
            "preset": saved,
            "presets": clip_presets.all_presets(self.cfg.clip.export_presets),
        }

    def clip_export_preset_delete(self, id: str = "") -> dict[str, Any]:
        """删除自定义导出预设；引用了它的自定义模式就地固化为解析后的 18 项。"""
        target_id = str(id or "").strip()
        if target_id in clip_presets.BUILTIN_CLIP_EXPORT_PRESET_IDS:
            raise WBError("VALIDATION", "内置导出预设只读，不能删除")
        items = [dict(item) for item in self.cfg.clip.export_presets if isinstance(item, dict)]
        remaining = [item for item in items if str(item.get("id") or "").strip() != target_id]
        if len(remaining) == len(items):
            raise WBError("NOT_FOUND", "找不到这个导出预设", target_id)
        presets_before = clip_presets.all_presets(items)
        migrated: list[dict[str, str]] = []
        for mode in self.cfg.app.task_modes or []:
            if not isinstance(mode, dict):
                continue
            steps = mode.get("steps")
            if not isinstance(steps, list):
                continue
            hit = False
            for step in steps:
                if not isinstance(step, dict) or step.get("module") != "clip.export":
                    continue
                params = step.get("params")
                if not isinstance(params, dict):
                    continue
                if str(params.get("export_preset_id") or "").strip() != target_id:
                    continue
                resolved, _notes = clip_presets.resolve_clip_export_params(
                    params,
                    presets_before,
                    self.cfg.clip,
                    check_bgm_exists=False,
                )
                params.update(resolved)
                params["export_preset_id"] = ""
                params.pop("preset_overrides", None)
                hit = True
            if hit:
                migrated.append(
                    {
                        "id": str(mode.get("id") or ""),
                        "name": str(mode.get("name") or ""),
                    }
                )
        self.cfg.clip.export_presets = clip_presets.validate_custom_presets(remaining)
        self.cfg.save()
        return {
            "deleted_id": target_id,
            "presets": clip_presets.all_presets(self.cfg.clip.export_presets),
            "migrated_modes": migrated,
        }

    def task_mode_select(self, mode_id: str = "") -> dict[str, Any]:
        wanted = str(mode_id or "").strip()
        known = {
            str(mode.get("id") or "") for mode in task_modes_mod.all_modes(self.cfg.app.task_modes)
        }
        if wanted not in known:
            raise WBError("NOT_FOUND", "找不到这个处理模式", wanted)
        self.cfg.app.active_task_mode = wanted
        self.cfg.save()
        return self.task_mode_list()

    def task_mode_save(
        self,
        id: str = "",
        name: str = "",
        steps: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        """保存自定义模式。

        内置模式不许原地覆盖（用户是拿它当模板用的，改了会影响所有默认路径），
        想改就先「另存为新模式」。同名再存一次时自动加序号，而不是静默覆盖别人的。
        """
        clean = task_modes_mod.validate_steps(steps if steps is not None else [])
        if not clean:
            raise WBError("VALIDATION", "处理模式至少要有一个模块")
        wanted = str(id or "").strip()
        modes = [dict(item) for item in self.cfg.app.task_modes]
        target: dict[str, Any] | None = None
        if wanted:
            if task_modes_mod.builtin_mode(wanted):
                raise WBError("CONFLICT", "内置处理模式不可直接覆盖，请点「另存为新模式」")
            target = next((item for item in modes if str(item.get("id")) == wanted), None)
            if target is None:
                raise WBError("NOT_FOUND", "找不到要覆盖的处理模式", wanted)
        label = str(name or "").strip()
        if not label:
            label = " + ".join(task_modes_mod.module_label(step["module"]) for step in clean)
        base = label
        used = {str(item.get("name") or "") for item in modes if item is not target}
        serial = 2
        while label in used:
            label = f"{base} {serial}"
            serial += 1
        record = {
            "id": wanted or new_id("tm"),
            "name": label,
            "steps": clean,
        }
        if target is None:
            modes.append(record)
        else:
            target.update(record)
        self.cfg.app.task_modes = modes
        self.cfg.app.active_task_mode = str(record["id"])
        self.cfg.app.task_modes_merge_auto_migrated = True
        self.cfg.save()
        payload = self.task_mode_list()
        payload["mode"] = record
        return payload

    def task_mode_delete(self, id: str = "") -> dict[str, Any]:
        wanted = str(id or "").strip()
        if task_modes_mod.builtin_mode(wanted):
            raise WBError("CONFLICT", "内置处理模式不能删除")
        modes = [dict(item) for item in self.cfg.app.task_modes]
        kept = [item for item in modes if str(item.get("id")) != wanted]
        if len(kept) == len(modes):
            raise WBError("NOT_FOUND", "找不到要删除的处理模式", wanted)
        self.cfg.app.task_modes = kept
        if self.cfg.app.active_task_mode == wanted:
            self.cfg.app.active_task_mode = task_modes_mod.DEFAULT_TASK_MODE_ID
        self.cfg.save()
        payload = self.task_mode_list()
        payload["deleted"] = wanted
        return payload

    def task_mode_pending_merges(self) -> dict[str, Any]:
        return self.pipelines.pending_merges()

    def task_mode_confirm_merge(
        self,
        pending_id: str = "",
        paths: list[str] | None = None,
        mode: str = "",
        title: str = "",
        post_steps: list[dict[str, Any]] | None = None,
        out_dir: str = "",
    ) -> dict[str, Any]:
        return self.pipelines.confirm_merge(
            pending_id=pending_id,
            paths=paths,
            mode=mode,
            title=title,
            post_steps=post_steps,
            out_dir=out_dir,
        )

    def task_mode_cancel_merge(self, pending_id: str = "") -> dict[str, Any]:
        return self.pipelines.cancel_merge(pending_id)

    def task_mode_run_projects(
        self,
        project_ids: list[str] | None = None,
        mode_id: str = "",
        steps: list[dict[str, Any]] | None = None,
        out_dir: str = "",
        force_rerun: bool = False,
    ) -> dict[str, Any]:
        return self.pipelines.run_for_existing_projects(
            project_ids or [],
            mode_id=mode_id,
            steps=steps,
            out_dir=out_dir,
            force_rerun=force_rerun,
        )

    def task_mode_pending_reviews(self) -> dict[str, Any]:
        return self.pipelines.pending_reviews()

    def task_mode_confirm_review(
        self, review_id: str = "", candidate_ids: list[str] | None = None
    ) -> dict[str, Any]:
        return self.pipelines.confirm_review(review_id=review_id, candidate_ids=candidate_ids)

    def task_mode_cancel_review(self, review_id: str = "") -> dict[str, Any]:
        return self.pipelines.cancel_review(review_id=review_id)

    def _merge_job(self, ctx: Any, payload: dict[str, Any]) -> dict[str, Any]:
        """合并本体：快速拼接优先，失败自动切精确重编码（只切一次），全程可取消。

        **为什么快速失败要自动切。** 预检判的是"规格一致"，但 `-c copy` 还会因为
        时间戳断层、moov 位置、非关键帧起点这些预检看不出来的原因失败。此时让用户
        自己发现、自己改模式、自己再点一次，纯属把技术细节甩给用户。切一次就够——
        精确也失败说明素材本身有问题，继续重试只是多等十分钟。
        """
        merge_id = str(payload.get("merge_id") or "")
        paths = [str(p) for p in (payload.get("paths") or [])]
        items = list(payload.get("items") or [])
        dest = Path(str(payload.get("dest") or ""))
        expected = int(payload.get("expected_ms") or 0)
        segments = [int(i.get("duration_ms") or 0) for i in items] or [0] * len(paths)
        target_spec = payload.get("target") or {}
        requested = str(payload.get("mode") or "quick")

        tmp = Path(str(self.cfg.cache_root)) / "tmp" / str(ctx.job_id)
        tmp.mkdir(parents=True, exist_ok=True)
        fallback_used = False
        note = ""

        def run_precise(out_path: Path) -> None:
            plan = merger.precise_plan(
                items,
                width=int(target_spec.get("width") or 1920),
                height=int(target_spec.get("height") or 1080),
                fps=float(target_spec.get("fps") or 30.0),
                sample_rate=int(target_spec.get("sample_rate") or 48000),
                channels=int(target_spec.get("channels") or 2),
            )
            ctx.log(
                f"精确重编码：{plan['count']} 段 → {plan['width']}×{plan['height']} "
                f"· {plan['fps']:g}fps · {plan['sample_rate']}Hz"
            )

            def report(progress: dict[str, Any]) -> None:
                ctx.progress(
                    0.1 + 0.85 * float(progress.get("fraction") or 0),
                    merger.progress_text(progress),
                )

            self._ffmpeg.merge_precise(
                inputs=paths,
                dest=out_path,
                plan=plan,
                segments_ms=segments,
                expected_ms=expected,
                encoder=self._encoder_name(),
                on_progress=report,
                should_cancel=ctx.should_cancel,
                # 中间 .ts 落到任务自己的 tmp 里（收尾由 _sweep_tmp 清）；
                # 把 Popen 交给 ctx，取消时才能杀掉正在跑的 ffmpeg。
                tmp_dir=tmp / "segs",
                on_proc=ctx.register_process,
            )

        try:
            if requested == "quick":
                listing = tmp / "concat.txt"
                # 时长齐全时才写 `duration` 行：缺一条就整份不写，宁可退回老形状，
                # 也不拿 0 去冒充（声明值会被写进时间轴，猜错比没有更糟）。
                quick_durations = (
                    segments
                    if len(segments) == len(paths) and all(ms > 0 for ms in segments)
                    else ()
                )
                listing.write_text(
                    merger.concat_list_text(paths, quick_durations), encoding="utf-8"
                )
                ctx.log(f"{len(paths)} 个片段，清单 {listing.name}")
                ctx.check_cancel()
                try:
                    ctx.progress(0.2, "拼接中")
                    self._ffmpeg.merge_copy(listing, dest, **ctx.guard_kwargs())
                except WBError as exc:
                    if exc.code == "CANCELED":
                        raise
                    fallback_used = True
                    note = merger.fallback_note()
                    ctx.log(f"{note}（原因：{exc.message}）")
                    # 失败那次的半成品先删掉，别和后面的成片混在一个目录里
                    try:
                        dest.unlink(missing_ok=True)
                    except OSError:
                        pass
                    dest = unique_path(dest.with_name(f"{dest.stem}_precise{dest.suffix}"))
                    if merge_id:
                        self.repo.merge_update(
                            merge_id,
                            mode="precise",
                            fallback_used=1,
                            output_path=str(dest),
                        )
                    ctx.progress(0.1, note)
                    run_precise(dest)
            else:
                ctx.progress(0.05, "准备精确重编码")
                ctx.check_cancel()
                run_precise(dest)

            ctx.progress(0.95, "校验成片")
            info = self._ffmpeg.probe(dest)
        except WBError as exc:
            if merge_id:
                status = "canceled" if exc.code == "CANCELED" else "failed"
                self.repo.merge_update(
                    merge_id,
                    status=status,
                    error="" if status == "canceled" else exc.message,
                    fallback_used=1 if fallback_used else 0,
                )
            raise
        finally:
            # 临时清单/中间文件不留：它们只对本次任务有用，留着只会占空间
            try:
                if tmp.is_dir():
                    for leftover in tmp.iterdir():
                        leftover.unlink(missing_ok=True)
                    tmp.rmdir()
            except OSError:
                pass

        actual = int(info.duration_ms or 0)
        delta = actual - expected
        mode_used = "precise" if (fallback_used or requested == "precise") else "quick"
        if merge_id:
            self.repo.merge_update(
                merge_id,
                status="succeeded",
                error="",
                mode=mode_used,
                output_path=str(dest),
            )
        self.events.emit_now("library.changed", {"reason": "merge"})
        ctx.progress(1.0, "完成")
        return {
            "merge_id": merge_id,
            "path": str(dest),
            "name": dest.name,
            "bytes": dest.stat().st_size if dest.is_file() else 0,
            "duration_ms": actual,
            "expected_ms": expected,
            "delta_ms": delta,
            "mode": mode_used,
            "requested_mode": requested,
            "fallback_used": fallback_used,
            "note": note,
            "count": len(paths),
            "target": target_spec,
        }

    def _sweep_tmp(self) -> list[str]:
        """开机清 `cache_root/tmp`：里面只有"某次任务自己建的临时目录"。

        `JobManager.__init__` 已经把上次没结束的任务标成失败，所以这些目录在没有
        对应运行中任务的情况下一定是垃圾。崩过一次之后不清理，磁盘上会攒下一堆
        `job_xxx` 空目录，用户翻缓存目录时只会以为程序在乱写东西。
        """
        root = Path(str(self.cfg.cache_root)) / "tmp"
        removed: list[str] = []
        if not root.is_dir():
            return removed
        for entry in root.iterdir():
            try:
                if entry.is_dir():
                    for child in entry.rglob("*"):
                        if child.is_file():
                            child.unlink()
                    for child in sorted(entry.rglob("*"), reverse=True):
                        if child.is_dir():
                            child.rmdir()
                    entry.rmdir()
                else:
                    entry.unlink()
                removed.append(entry.name)
            except OSError:
                continue
        return removed

    def _allowed_roots(self) -> list[str]:
        roots = [
            self.cfg.media_root,
            self.cfg.cache_root,
            self.cfg.models_root,
            os.path.dirname(self.cfg.db_path),
            # 日志目录：界面上「打开日志目录」要做 fs.reveal，不在白名单里会被拒
            self.logs["dir"],
        ]
        if self.cfg.source_path:
            roots.append(os.path.dirname(self.cfg.source_path))
        if self.cfg.export_dir:
            roots.append(os.path.abspath(self.cfg.export_dir))
        return [os.path.abspath(r) for r in roots if r]

    def _remember_picked_dir(self, path: str | None) -> None:
        """记下用户从系统对话框亲手选的目录（进程内，最多留 32 个）。

        **为什么要有这份名单。** 输出目录可以落在工作区外（用户的素材盘），
        但 `merge_start` 不能因此接受页面递来的任意字符串——那就成了一个
        「往任意目录写文件」的原语。判据是「这个人真的在系统对话框里点过它」，
        而对话框是桌面层弹的，只有服务端这边记得住。
        """
        raw = str(path or "").strip()
        if not raw:
            return
        target = os.path.normcase(os.path.abspath(os.path.expandvars(os.path.expanduser(raw))))
        if target in self._picked_dirs:
            self._picked_dirs.remove(target)
        self._picked_dirs.append(target)
        del self._picked_dirs[:-32]

    def _resolve_manual_out_dir(self, out_dir: str) -> Path:
        """校验用户手选/手填的输出目录，返回规范化后的 Path。

        四条判据缺一不可：绝对路径、不是设备命名空间伪路径、是已存在的目录、
        在工作区内或本次进程里被对话框选过。失败一律 `VALIDATION`——这是用户
        能自己改的错，不该报成内部错误。
        """
        from video_workbench.infra.files import is_within

        raw = str(out_dir or "").strip()
        expanded = os.path.expandvars(os.path.expanduser(raw))
        if not os.path.isabs(expanded):
            raise WBError("VALIDATION", "输出目录要给绝对路径", raw)
        if expanded.startswith("\\\\?\\") or expanded.startswith("\\\\.\\"):
            raise WBError("VALIDATION", "输出目录不能是设备路径", raw)
        target = os.path.abspath(expanded)
        if os.path.isfile(target):
            raise WBError("VALIDATION", "输出目录指向的是一个文件，不是文件夹", target)
        if not os.path.isdir(target):
            raise WBError("VALIDATION", "输出目录不存在，先在资源管理器里建好", target)
        in_roots = any(is_within(root, target) for root in self._allowed_roots())
        picked = os.path.normcase(target) in self._picked_dirs
        if not (in_roots or picked):
            raise WBError(
                "VALIDATION",
                "输出目录要在工作区内，或者用「选择输出目录」按钮选一次",
                target,
            )
        return Path(target)

    def _resolve_export_out_dir(self, out_dir: str = "") -> tuple[Path, bool]:
        """解析字幕/视频导出目录，返回 ``(目标目录 Path, 是否为自定义目录 bool)``。"""
        if str(out_dir or "").strip():
            return self._resolve_manual_out_dir(out_dir), True

        raw_cfg_dir = str(getattr(self.cfg.storage, "export_dir", "") or "").strip()
        cfg_dir = str(self.cfg.export_dir or "").strip()
        if raw_cfg_dir or cfg_dir:
            raw_val = cfg_dir or raw_cfg_dir
            expanded = os.path.expandvars(os.path.expanduser(raw_val))
            if (
                not expanded
                or not os.path.isabs(expanded)
                or expanded.startswith("\\\\?\\")
                or expanded.startswith("\\\\.\\")
            ):
                raise WBError("VALIDATION", "默认导出目录路径不合法", raw_val)
            target = os.path.abspath(expanded)
            if target.startswith("\\\\?\\") or target.startswith("\\\\.\\"):
                raise WBError("VALIDATION", "默认导出目录不能是设备路径", raw_val)
            if os.path.isfile(target):
                raise WBError("VALIDATION", "默认导出目录指向的是一个文件，不是文件夹", target)
            if not os.path.isdir(target):
                raise WBError("VALIDATION", "默认导出目录不存在，请先创建或在设置中修改", target)
            return Path(target), True

        return Path("export"), False

    def subtitle_reveal_export(self, path: str = "") -> dict[str, Any]:
        """打开字幕或烧录视频的导出目录（仅限已授权导出路径，不放宽 fs.reveal 白名单）。"""
        raw = str(path or "").strip()
        if not raw:
            raise WBError("VALIDATION", "缺少导出路径")
        expanded = os.path.expandvars(os.path.expanduser(raw))
        if expanded.startswith("\\\\?\\") or expanded.startswith("\\\\.\\"):
            raise WBError("VALIDATION", "路径不能是设备路径", raw)
        target = os.path.abspath(expanded)
        if target.startswith("\\\\?\\") or target.startswith("\\\\.\\"):
            raise WBError("VALIDATION", "路径不能是设备路径", raw)

        target_path = Path(target)
        norm_target = os.path.normcase(target)
        if target_path.is_file() or (not target_path.is_dir() and bool(target_path.suffix)):
            norm_dir = os.path.normcase(str(target_path.parent))
        else:
            norm_dir = norm_target

        in_roots = any(is_within(root, target) for root in self._allowed_roots())
        in_picked = (
            norm_target in self._picked_dirs
            or norm_dir in self._picked_dirs
            or any(is_within(p, target) for p in self._picked_dirs)
        )
        in_assets = False
        if not (in_roots or in_picked):
            with DB_LOCK:
                row = self.conn.execute(
                    "SELECT 1 FROM wb_asset WHERE kind IN ('subtitle', 'export') AND path = ? LIMIT 1",
                    (target,),
                ).fetchone()
                if row is not None:
                    in_assets = True
                else:
                    rows = self.conn.execute(
                        "SELECT path FROM wb_asset WHERE kind IN ('subtitle', 'export')"
                    ).fetchall()
                    for asset_row in rows:
                        asset_raw = (
                            asset_row["path"] if isinstance(asset_row, dict) else asset_row[0]
                        )
                        if not asset_raw:
                            continue
                        asset_abs = os.path.abspath(str(asset_raw))
                        asset_norm = os.path.normcase(asset_abs)
                        asset_parent = os.path.normcase(os.path.dirname(asset_abs))
                        if (
                            norm_target == asset_norm
                            or norm_target == asset_parent
                            or norm_dir == asset_parent
                        ):
                            in_assets = True
                            break

        if not (in_roots or in_picked or in_assets):
            raise WBError("VALIDATION", "只允许打开已授权的导出目录")

        if target_path.is_file():
            folder = target_path.parent
        elif target_path.is_dir():
            folder = target_path
        elif target_path.parent.is_dir():
            folder = target_path.parent
        else:
            raise WBError("NOT_FOUND", "导出文件和所在目录都不在了", str(target_path))

        try:
            if os.name == "nt":
                os.startfile(str(folder))  # noqa: S606 - 本机 GUI 应用，路径已过授权校验
            else:  # pragma: no cover - 非目标平台
                opener = shutil.which("open") or shutil.which("xdg-open")
                if not opener:
                    raise WBError("UNSUPPORTED", "这个系统没有可用的打开方式")
                subprocess.Popen([opener, str(folder)])  # noqa: S603
        except OSError as exc:
            raise WBError("PROCESS_FAILED", "无法打开资源管理器", str(exc)) from exc
        return {"path": str(folder)}

    def fs_reveal(self, path: str) -> dict[str, Any]:
        """在资源管理器里定位一个文件。

        **只允许已存在的、落在已知根目录内的路径。** 这个接口的参数来自页面，
        不加约束的话它就是一个"打开任意路径"的原语——虽然只是打开，
        但足以用来探测本机目录结构。
        """
        from video_workbench.infra.files import is_within

        target = os.path.abspath(os.path.expandvars(os.path.expanduser(str(path))))
        if not any(is_within(root, target) for root in self._allowed_roots()):
            raise WBError("VALIDATION", "只允许打开工作区内的路径")
        if not os.path.exists(target):
            raise WBError("NOT_FOUND", "路径不存在", target)
        try:
            if os.name == "nt":
                # /select 会打开父目录并选中该文件，比单纯 open 更符合"定位到"的意图
                os.startfile(  # noqa: S606 - 本机 GUI 应用，非不可信输入
                    os.path.dirname(target) if os.path.isfile(target) else target
                )
            else:  # pragma: no cover - 非目标平台
                shutil.which("open") or shutil.which("xdg-open")
        except OSError as exc:
            raise WBError("PROCESS_FAILED", "无法打开资源管理器", str(exc)) from exc
        return {"path": target}

    # ------------------------------------------------------- 诊断

    def _diagnostics_sections(self) -> list[tuple[str, str]]:
        """诊断包的正文分段。全部纯文本，方便人直接读，不依赖任何工具。"""
        deps = {
            "ffmpeg": self._ffmpeg.ffmpeg or "(未找到)",
            "ffprobe": self._ffmpeg.ffprobe or "(未找到)",
            "yt_dlp": "已装" if find_spec("yt_dlp") is not None else "未装",
            "asr_runtime": "已装" if self._runtime_status().get("ready") else "未装",
        }
        db_info = {
            "path": self.cfg.db_path,
            "exists": os.path.isfile(self.cfg.db_path),
            "schema_version": schema_version(self.conn),
        }
        errors = chr(10).join(f"{code}: {text}" for code, text in sorted(ERROR_CODES.items()))
        counts = {
            "projects": self.repo.project_count()
            if hasattr(self.repo, "project_count")
            else "(未统计)",
        }
        return [
            ("环境", chr(10).join(log_mod.environment_lines())),
            (
                "应用",
                chr(10).join(
                    [
                        f"name: {APP_NAME}",
                        f"version: {__version__}",
                        f"skin: {self.cfg.ui.skin}",
                        f"language: {self.cfg.app.language}",
                        f"media_server: {self.cfg.app.media_server}",
                        f"config: {self.cfg.source_path or '(默认)'}",
                        f"uptime_seconds: {round(time.time() - self.started_at, 1)}",
                    ]
                ),
            ),
            ("依赖", chr(10).join(f"{key}: {value}" for key, value in deps.items())),
            (
                "数据库",
                chr(10).join(f"{key}: {value}" for key, value in db_info.items()),
            ),
            (
                "目录",
                chr(10).join(
                    [
                        f"media: {self.cfg.media_root}",
                        f"cache: {self.cfg.cache_root}",
                        f"models: {self.cfg.models_root}",
                        f"logs: {self.logs['dir']}",
                    ]
                ),
            ),
            ("错误码表", errors),
            ("统计", chr(10).join(f"{key}: {value}" for key, value in counts.items())),
            (
                "启动恢复",
                json.dumps(getattr(self, "recovery", {}), ensure_ascii=False, indent=2),
            ),
        ]

    # ------------------------------------------------------ 首次启动向导

    def app_onboard(self, runtime: str = "") -> dict[str, Any]:
        """五件事体检 + 是不是第一次来。

        纯只读：不改配置、不下载、不发请求（登录态读的是本地 key 文件）。

        ``runtime`` 由窗口外壳传（``"electron"`` / ``""``）。Electron 壳自带浏览器
        内核，WebView2 那项不算阻塞——透传给 ``onboard_core.report``，判定只有一份。
        """
        report = onboard_core.report(
            cfg=self.cfg,
            gateway=self._gateway,
            command_line=Path(getattr(__import__("sys"), "executable", "")).name or "python",
            runtime=str(runtime or ""),
        )
        report["first_run"] = not bool(self.cfg.ui.onboarded)
        return report

    def app_onboard_done(self, skipped: bool = False) -> dict[str, Any]:
        """记下"看过了"。跳过一次也算看过——否则每次启动都弹窗，属于骚扰。"""
        self.cfg.apply({"ui": {"onboarded": True}})
        self.cfg.save()
        return {"onboarded": True, "skipped": bool(skipped)}

    def app_demo_import(self, language: str = "") -> dict[str, Any]:
        """把内置示例素材导入素材库，返回那个项目的 id（首次启动向导用）。

        为什么要有它：干净机器上「导入 → 转录 → 总结 → 导出」这条闭环没有输入，
        用户第一步就得自己找一个视频。这一段 15–20 秒带语音的短片让向导能在
        三分钟里把闭环走完一次。

        **``language`` 缺省读界面语言。** 英文界面配的是英文语音素材，因为那条路的
        默认引擎是 Parakeet（只支持英文与欧洲语言，D7.5 第 2 条）——拿中文语音喂它
        转出乱码，用户第一次见到这个产品就学到"它不准"。显式传参只是给测试与
        「临时切一下语言试试」留的口子；``language=""`` 时读 ``cfg.app.language``，
        所以零参调用点的行为与加参数之前一致（中文界面仍然拿原版素材）。

        **不另写导入器**：拷一份到 ``media_root/demo/`` 之后原路交给
        ``core.importer.import_videos``（与 ``import.local`` 同一个 owner）。库记录里
        记的必须是用户自己那棵树下的那份——安装目录里的原件会被卸载/升级带走。

        素材不在就报 ``skipped_reason``，**不抛**：示例素材是加分项，不是可用前提，
        不能因为打包漏了一个文件就让向导整页报错。
        """
        want = str(language or "").strip() or str(getattr(self.cfg.app, "language", "") or "")
        asset = onboard_core.demo_path(want)
        payload: dict[str, Any] = {
            "project_id": "",
            "name": "",
            "path": str(asset),
            "imported": 0,
            "skipped_reason": "",
            # 实际用的那份素材的语种（``zh`` / ``en``）。英文版不在包里时这里会是
            # ``zh``，界面能据此说清"本该是英文那份，但包里没有"。
            "language": "en" if onboard_core.wants_english(want) else "zh",
        }
        try:
            present = asset.is_file() and asset.stat().st_size > 0
        except OSError:
            present = False
        if not present and payload["language"] == "en":
            # 英文版缺失就平滑回退到原版：少一个 mp4 不该让英文界面的演示整块消失。
            asset = onboard_core.demo_path("")
            payload["path"] = str(asset)
            payload["language"] = "zh"
            try:
                present = asset.is_file() and asset.stat().st_size > 0
            except OSError:
                present = False
        if not present:
            payload["skipped_reason"] = f"内置示例素材不在：{asset}"
            return payload
        stage = Path(str(self.cfg.media_root)) / "demo"
        target = stage / asset.name
        try:
            stage.mkdir(parents=True, exist_ok=True)
            if not target.is_file() or target.stat().st_size != asset.stat().st_size:
                shutil.copy2(asset, target)
        except OSError as exc:
            payload["skipped_reason"] = f"示例素材拷贝失败：{exc}"
            return payload
        try:
            out = import_videos(
                [str(target)],
                media_root=self.cfg.media_root,
                repo=self.repo,
                prober=self._probe,
                thumbs=self._thumb,
                make_thumbs=True,
                recursive=False,
            )
        except WBError as exc:
            payload["skipped_reason"] = exc.message
            return payload
        imported = out.get("imported") or []
        skipped = out.get("skipped") or []
        failed = out.get("failed") or []
        row = (imported or skipped or failed or [{}])[0]
        path = str(row.get("path") or target)
        payload["project_id"] = str(row.get("project_id") or "")
        payload["path"] = path
        payload["name"] = Path(path).stem
        payload["imported"] = len(imported)
        if not imported:
            payload["skipped_reason"] = str(
                row.get("reason") or row.get("message") or "没有导入任何文件"
            )
        return payload

    def app_migration_notice(self) -> dict[str, Any]:
        """搬家提示已随旧配置层退场：保留 RPC 只为旧前端兼容，恒返回空态。"""
        return {"notice": None, "dismissed": False}

    def app_migration_notice_dismiss(self) -> dict[str, Any]:
        """没有提示可确认，也不写配置；保留 RPC 只为旧前端兼容。"""
        return {"notice": None, "dismissed": True}

    def app_diagnostics(self, path: str = "", log_lines: int = 400) -> dict[str, Any]:
        """导出一个诊断 zip：环境 + 脱敏配置 + 最近日志。

        不联网、不上传：包落在本地，用户自己去发。
        """
        target = str(path or "").strip()
        if target:
            resolved = Path(os.path.abspath(os.path.expanduser(target)))
            inside = any(is_within(root, str(resolved)) for root in self._allowed_roots())
            if not inside:
                raise WBError("VALIDATION", "诊断包只能写到媒体/缓存/日志目录里", str(resolved))
            if resolved.suffix.lower() != ".zip":
                resolved = resolved.with_suffix(".zip")
        else:
            folder = Path(self.cfg.media_root) / "diagnostics"
            folder.mkdir(parents=True, exist_ok=True)
            stamp = db_now_iso().replace(":", "").replace("-", "")[:15]
            resolved = Path(unique_path(str(folder / f"diagnostics-{stamp}.zip")))
        try:
            bundle = log_mod.write_bundle(
                resolved,
                title=f"{APP_NAME} 诊断包",
                sections=self._diagnostics_sections(),
                config_yaml=render_config_text(self.cfg),
                log_file=self.logs["file"],
                log_lines=max(20, min(5000, int(log_lines or 400))),
            )
        except OSError as exc:
            raise WBError("IO", "诊断包写不出去（目录可能没权限或满了）", str(exc)) from exc
        self.logger.info("诊断包已导出 %s（%s 字节）", bundle["path"], bundle["bytes"])
        return bundle

    def app_log_tail(self, lines: int = 200) -> dict[str, Any]:
        """最近若干行日志（已脱敏）。界面的"复制日志"用它。"""
        limit = max(1, min(2000, int(lines or 200)))
        rows = log_mod.tail_lines(self.logs["file"], limit)
        text = log_mod.redact(chr(10).join(rows))
        return {
            "file": self.logs["file"],
            "dir": self.logs["dir"],
            "lines": len(rows),
            "text": text,
            "files": log_mod.list_logs(self.logs["dir"]),
        }

    def open_url(self, url: str) -> dict[str, Any]:
        """用系统浏览器打开一个链接（发布记录里的「打开视频」）。

        只放 http/https：这个接口的参数来自页面，放开 `file:` 之类就等于
        给了一个"打开本机任意东西"的原语。
        """
        from urllib.parse import urlparse

        target = str(url or "").strip()
        parsed = urlparse(target)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise WBError("VALIDATION", "只允许打开 http/https 链接")
        try:
            if os.name == "nt":
                os.startfile(target)  # noqa: S606 - 用户点出来的链接
            else:  # pragma: no cover - 非目标平台
                opener = shutil.which("open") or shutil.which("xdg-open")
                if not opener:
                    raise WBError("UNSUPPORTED", "这个系统没有可用的打开方式")
                subprocess.Popen([opener, target])  # noqa: S603
        except OSError as exc:
            raise WBError("PROCESS_FAILED", "打不开这个链接", str(exc)) from exc
        return {"url": target}

    def fs_media(self) -> dict[str, Any]:
        """媒体根目录。页面要知道"打开媒体目录"开的是哪儿，而不是自己拼。"""
        return {
            "path": self.cfg.media_root,
            "exists": os.path.isdir(self.cfg.media_root),
        }

    def fs_pick(self, kind: str = "dir") -> dict[str, Any]:
        """打开系统选择框。桌面层注入的 ``picker`` 才有实现。

        选文件夹时顺手记一笔（见 `_remember_picked_dir`）：`merge.start` 之后
        才敢接受这个目录当输出位置。选文件不记——那是素材，不是写盘目标。
        """
        if self.picker is None:
            raise WBError("UNSUPPORTED", "当前运行方式不支持系统对话框")
        normalized = str(kind or "").strip().lower() or "dir"
        picked = self.picker(normalized)
        if normalized == "dir":
            self._remember_picked_dir(picked)
        return {"path": picked}

    # ------------------------------------------------------- 退出

    def close(self) -> None:
        """退出：先让任务线程停手，再关事件线程，最后关库。

        顺序不能换。`shutdown()` 会杀掉在跑任务的子进程并等它们收尾（有超时）；
        超时后仍活着的线程走到收尾那一腿时，库必须**还在**——否则它连「为什么失败」
        都写不进去。所以关库放在最后，并且走 `Repo.close()`：它与所有写入共用同一把
        `DB_LOCK`，不会把正在执行的游标关在半途。
        """
        # 流水线先停：它自己写 wb_job、也不在 JobManager 的线程表里，
        # 晚停一步就会在 repo 关掉之后往库里写快照（撞 closed database）。
        self.pipelines.shutdown()
        self.jobs.shutdown()
        self.events.close()
        self.repo.close()
        # 明文 Cookie 不留在盘上：docstring 一直承诺"退出即失效"，
        # 之前只做了前半句（写在临时目录），删除这一步从来没写过（2026-11-07）。
        if self._cookie_file:
            cookies_mod.remove(self._cookie_file)
            self._cookie_file = None


class _PickParams(BaseModel):
    kind: str = "dir"


class _UnconfiguredClient:
    """没配模型时的替身：一叫就抛，好让 `clipper.generate` 走规则兜底。

    直接抛 `LLM_NOT_CONFIGURED` 而不是返回假内容——兜底候选会明确标
    `source="rule"`，界面上写"位置可用，但没有内容含义"。
    """

    model = ""

    def chat(self, *_args: Any, **_kwargs: Any) -> str:
        raise ChatError("LLM_NOT_CONFIGURED", "还没有配置大模型")


def _load_json(path: Path) -> Any:
    """读侧车 json；不存在或坏了都返回 None——侧车只是缓存/辅助，不该抛。"""
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _dump_json(path: Path, data: Any) -> None:
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_text(target, json.dumps(data, ensure_ascii=False, indent=2) + "\n")


def _bundle_project(project: dict[str, Any]) -> dict[str, Any]:
    """把 ``wb_project`` 的一行翻成总结器认的字段名。

    只做**键名映射**，不补内容：表里没有的（简介、标签、分区）一律留空，
    让提示词里的「（无）」出现。凭空填一个"未知"上去，模型会当成素材的一部分。
    """
    page = int(project.get("page_no") or 1)
    return {
        "bvid": str(project.get("bvid") or ""),
        "aid": int(project.get("aid") or 0),
        "cid": int(project.get("cid") or 0),
        "page": page,
        # 单集项目不知道总集数；写 1 比写 0 诚实——0 会让提示词出现「第 1 / 0 P」。
        "page_count": int(project.get("page_count") or 1),
        "title": str(project.get("title") or ""),
        "up_name": str(project.get("up_name") or ""),
        "up_mid": int(project.get("up_mid") or 0),
        "desc": str(project.get("desc") or ""),
        "tname": str(project.get("tname") or ""),
        "tags": list(project.get("tags") or []),
        "duration_sec": float(project.get("duration_sec") or 0),
    }


def _usage_totals(rows: list[dict[str, Any]]) -> dict[str, Any]:
    """这条视频累计。

    按库里所有版本求和，不是「最后一次的账」——小村的问题是「这条视频一共花了多少」，
    打磨七八版之后只看最新一版会严重低估。缺字段的老版本按 0 计，不报错。
    """
    out = {
        "versions": len(rows),
        "calls": 0,
        "prompt_tokens": 0,
        "completion_tokens": 0,
        "total_tokens": 0,
        "seconds": 0.0,
    }
    for row in rows:
        usage = row.get("usage") if isinstance(row.get("usage"), dict) else {}
        for key in ("calls", "prompt_tokens", "completion_tokens"):
            try:
                out[key] += int(usage.get(key) or 0)
            except (TypeError, ValueError):
                continue
        # 老版本只记了 calls，没有 total_tokens；能凑就用输入+输出
        # 兜出总量，凑不出就按 0——宁可少算，不凭空造数。
        try:
            given = int(usage.get("total_tokens") or 0)
        except (TypeError, ValueError):
            given = 0
        if not given:
            try:
                given = int(usage.get("prompt_tokens") or 0) + int(
                    usage.get("completion_tokens") or 0
                )
            except (TypeError, ValueError):
                given = 0
        out["total_tokens"] += given
        try:
            out["seconds"] = round(out["seconds"] + float(usage.get("seconds") or 0), 1)
        except (TypeError, ValueError):
            continue
    return out


def _version_rows(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """按时间正序算相邻版本的字段差异，再按界面顺序（新→旧）返回。"""
    ordered = sorted(rows, key=lambda item: int(item.get("version") or 0))
    out: list[dict[str, Any]] = []
    previous = None
    for row in ordered:
        out.append(_version_row(row, previous))
        previous = row
    out.reverse()
    return out


def _version_row(row: dict[str, Any], previous: dict[str, Any] | None = None) -> dict[str, Any]:
    """版本列表的一行。只挑界面要显示的，别把整篇正文塞进列表。

    ``changed_fields`` 是这一版相对上一版的**实际内容差异**，不是模型自述：
    ``revise_note`` 由模型自己写，恢复版还会被写成“恢复自第 N 版”，把它当
    “实际改动”展示会把来源误读成内容变化（bili-scribe 的版本列表也把两者分开）。
    回退版不参与字段级比对：它没有“改”这回事，``changed_fields`` 为 ``None``。
    """
    content = dict(row.get("content") or {})
    usage = dict(row.get("usage") or {})
    restored_version = 0
    try:
        restored_version = int(usage.get("restored_version") or 0)
    except (TypeError, ValueError):
        restored_version = 0
    changed_fields = None
    if not usage.get("restored_from") and previous is not None:
        changed_fields = summarizer.diff_fields(dict(previous.get("content") or {}), content)
    return {
        "id": row.get("id"),
        "version": int(row.get("version") or 1),
        "role": row.get("role") or "",
        "model": row.get("model") or "",
        "chars": int(row.get("chars") or 0),
        "created_at": row.get("created_at") or "",
        "status": row.get("status") or "",
        # 合集总览没有 ``one_line``（它有一句 ``theme``）；版本列表只有一列显示摘要，
        # 让 ``one_line`` 兜到 ``theme`` 上，前端就不用为两种 scope 写两套渲染。
        "one_line": str(content.get("one_line") or content.get("theme") or ""),
        "theme": str(content.get("theme") or ""),
        "revise_note": str(content.get("revise_note") or ""),
        "restored_version": restored_version,
        "changed_fields": changed_fields,
        # 版本列表要能直接显示每版花了多少，不必再逐版回查。
        "usage": usage,
    }
