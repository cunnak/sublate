"""用例层：把所有基础设施拼起来，对外只暴露 RPC。

这一层负责**装配顺序**和**跨模块规则**，不负责具体干活：

- 配置 → 数据库 → 仓储 → 事件 → 任务，顺序不能乱（任务要写库，库要读配置）；
- "保存设置"要同时做三件事：改内存、写文件、通知界面。少一步就是
  "看起来保存了但下次打开又回去了"或者"保存了但界面不变"。

Phase 0 只有骨架方法（信息、设置、框架、任务控制）。下载 / 转录 / 切片
等真实业务在后续阶段挂到同一个 ``jobs`` 上，不改这里的结构。
"""

from __future__ import annotations

import copy  # noqa: F401
import csv  # noqa: F401
import hashlib  # noqa: F401
import io  # noqa: F401
import json  # noqa: F401
import os  # noqa: F401
import re  # noqa: F401
import shutil  # noqa: F401
import subprocess  # noqa: F401
import tempfile  # noqa: F401
import threading  # noqa: F401
import time  # noqa: F401
from importlib.util import find_spec  # noqa: F401
from pathlib import Path  # noqa: F401
from typing import Any, Callable, Literal  # noqa: F401

from pydantic import BaseModel, ConfigDict, Field, field_validator  # noqa: F401

from video_workbench import APP_NAME, __version__  # noqa: F401
from video_workbench.app.errors import ERROR_CODES, WBError  # noqa: F401
from video_workbench.app.events import EventBus  # noqa: F401
from video_workbench.app.jobs import (  # noqa: F401
    PIPELINE_JOB_TYPE,
    JobContext,
    JobManager,
    exit_conflict_error,
)
from video_workbench.app.rpc import Router  # noqa: F401
from video_workbench.config import (  # noqa: F401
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
from video_workbench.core import (  # noqa: F401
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
from video_workbench.core import bili_subs as bili_subs_core  # noqa: F401
from video_workbench.core import cover as cover_core  # noqa: F401
from video_workbench.core import bbdown_installer as bbdown_installer_mod  # noqa: F401
from video_workbench.core import downloader as downloader_mod  # noqa: F401
from video_workbench.core import ffmpeg_errors as ffmpeg_errors_core  # noqa: F401
from video_workbench.core import frames as frames_core  # noqa: F401
from video_workbench.core import legacy_import  # noqa: F401
from video_workbench.core import layout as layout_mod  # noqa: F401
from video_workbench.core import note_export  # noqa: F401
from video_workbench.core import onboard as onboard_core  # noqa: F401
from video_workbench.core import overview as overview_core  # noqa: F401
from video_workbench.core import proxy as proxy_core  # noqa: F401
from video_workbench.core import publisher as publisher_core  # noqa: F401
from video_workbench.core import recovery as recovery_core  # noqa: F401
from video_workbench.core import resolver as resolver_mod  # noqa: F401
from video_workbench.core import styles as styles_core  # noqa: F401
from video_workbench.core import summary_source as summary_source_mod  # noqa: F401
from video_workbench.core import subtitle_concurrency as subtitle_concurrency_mod  # noqa: F401
from video_workbench.core import task_modes as task_modes_mod  # noqa: F401
from video_workbench.core import youtube as youtube_core  # noqa: F401
from video_workbench.core.bili import default_gateway, map_bili_error  # noqa: F401
from video_workbench.infra import crispasr_runtime as crispasr_runtime_mod  # noqa: F401
from video_workbench.core.downloader import BACKENDS  # noqa: F401
from video_workbench.core.importer import import_videos  # noqa: F401
from video_workbench.core.importer import probe_drop as probe_drop_core  # noqa: F401
from video_workbench.core.probe import make_thumbnail, probe_file  # noqa: F401
from video_workbench.core.stages import STAGE_LABELS, STAGE_ORDER, stage_label  # noqa: F401
from video_workbench.core.transcriber import (  # noqa: F401
    format_srt,
    invalidate_cache as invalidate_transcribe_cache,
    make_transcribe_handler,
)
from video_workbench.infra import cookies as cookies_mod  # noqa: F401
from video_workbench.infra import fonts as fonts_mod  # noqa: F401
from video_workbench.infra import languages  # noqa: F401
from video_workbench.infra import log as log_mod  # noqa: F401
from video_workbench.infra import models as models_mod  # noqa: F401
from video_workbench.infra import picked_dirs as picked_dirs_mod  # noqa: F401
from video_workbench.infra import resources as resources_mod  # noqa: F401
from video_workbench.infra.db import DB_LOCK, open_and_migrate, schema_version  # noqa: F401
from video_workbench.infra.db import now_iso as db_now_iso  # noqa: F401
from video_workbench.infra.ffmpeg import (  # noqa: F401
    FFmpeg,
    detect_encoder,
    detect_software_encoder,
    media_timeout,
    subtitle_filter,
)
from video_workbench.infra.files import (  # noqa: F401
    atomic_write_text,
    disk_usage,
    ensure_free_space,
    is_within,
    sanitize_name,
    reserve_output_pair,
    unique_path,
)
from video_workbench.infra.llm import (  # noqa: F401
    ChatClient,
    ChatError,
    probe_local_models,
    thinking_warning,
)
from video_workbench.infra.notecache import NoteCache  # noqa: F401
from video_workbench.infra.subtitle_cache import SubtitleCache  # noqa: F401
from video_workbench.infra.repo import Repo, RepoClosed, new_id  # noqa: F401
from video_workbench.infra.resources import (  # noqa: F401
    SOFTWARE_ENCODER,
    cached_nvidia,
    detect_nvidia_cuda,
    hardware_summary,
    heavy_concurrency,
    resolve_transcribe_device,
)
from video_workbench.workers.batch_worker import (  # noqa: F401
    BATCH_TYPE,
    CHILD_TYPE,
    failed_items,
    make_batch_handler,
)
from video_workbench.workers.download_worker import make_download_handler  # noqa: F401
from video_workbench.core.quality_guard import PLAYURL_ENDPOINT, parse_playurl_quality  # noqa: F401
from video_workbench.app.handlers import (
    SystemCoreMixin, AppSettingsMixin, AppDiagnosticsMixin, LibraryMixin, StylesMixin,
    BiliAuthMixin, DownloadMixin, TranscribeMixin, SubtitleCoreMixin, SubtitleGlossaryMixin,
    SubtitleOptimizeSplitMixin, SubtitleTranslateMixin, SubtitleExportMixin, SummaryLightMixin,
    SummaryRpcMixin, SummaryJobMixin, SummaryExportMixin, SummaryCollectionMixin,
    PublishResolveMixin, PublishActionsMixin, ClipAnalyzeMixin, ClipAnalyzeChunksMixin,
    ClipCompactRefineMixin, ClipCandidatesMixin, ClipChaptersMixin, ClipCopyCoverMixin,
    ClipExportPlanMixin, ClipExportPlanImplMixin, ClipExportRunMixin, ClipExportJobMixin,
    ClipChaptersExportMixin, ClipNleMixin, ClipFocusMixin, MergeMixin, TaskModesMixin,
)
from video_workbench.app.schemas import (  # noqa: F401
    ApplyOptimizeParams, ApplySplitParams, ApplyTranslationParams, ArchiveParams,
    BbdownInstallParams, BiliAuthStatusParams, BiliCookieLoginParams, BiliQrPollParams,
    ClipAnalyzeParams, ClipChapterMergeParams, ClipChaptersCompactParams,
    ClipChaptersTextParams, ClipCompactParams, ClipCompactRestoreParams, ClipCopyParams,
    ClipCopySaveParams, ClipCoverFramesParams, ClipCoverParams, ClipCoverUploadParams,
    ClipCreateParams, ClipDeleteParams, ClipDeliverParams, ClipExportBatchParams,
    ClipExportMergedParams, ClipExportParams, ClipExportPresetDeleteParams,
    ClipExportPresetSaveParams, ClipExportsParams, ClipFocusAnalyzeParams, ClipFocusParams,
    ClipFocusSaveParams, ClipFocusSubjectParams, ClipHighlightsParams, ClipHudPreviewParams,
    ClipRefineParams, ClipTopicCompileParams, ClipUpdateParams, ClipVisualLayoutParams,
    CollectionOverviewParams, DeleteManyParams, DeletePreviewParams, DemoParams,
    DesktopPrefsPutParams, DiagnosticsParams, DownloadParams, DownloadRetryParams, EmptyParams,
    ExportChangeOutputParams, ExportControlParams, ExportEnqueueParams,
    ExportRetrySoftwareParams, FsProbeDropParams, GlossaryCsvParams, GlossaryExportParams,
    GlossaryPutParams, IdParams, ImportParams, JobClearParams, LegacyCleanParams,
    LegacyImportRunParams, LightPrepareParams, LightProbeParams, ListParams, LogTailParams,
    MAX_BATCH_PROJECTS, MAX_DROP_PATHS, MergePreflightParams, MergeRevealOutputParams,
    MergeSourcesParams, MergeStartParams, ModelImportParams, ModelParams, NleInfoParams,
    NoParams, OnboardDoneParams, OpenUrlParams, OptimizeDismissParams, OptimizeParams,
    PeaksParams, ProjectIdParams, ProxyEnsureParams, PublishDoParams, PublishGetParams,
    PublishListParams, PublishNoteParams, PublishPreviewParams, PublishRecordsParams,
    PublishRegenerateParams, PublishResolveVideoParams, PublishWithdrawParams, RailParams,
    RecoverySaveParams, ResolveParams, RevealParams, RuntimeImportParams,
    RuntimeInstallParams, SOURCE_GROUPS, SettingsPutParams, SkinParams, SplitDismissParams,
    SplitParams, StyleEffectiveParams, StyleEffectivePutParams, StyleEffectiveResetParams,
    StyleFileParams, StyleKeyParams, StyleRenderParams, StyleSaveParams,
    SubtitleExportParams, SubtitleGetParams, SubtitleOpParams, SubtitleRevealExportParams,
    SubtitleSaveParams, SummaryExportParams, SummaryGetParams, SummaryRefineParams,
    SummaryRestoreParams, SummaryStartParams, TaskModeCancelMergeParams,
    TaskModeCancelReviewParams, TaskModeConfirmMergeParams, TaskModeConfirmReviewParams,
    TaskModeDeleteParams, TaskModeRunProjectsParams, TaskModeSaveParams,
    TaskModeSelectParams, TaskModeStepRerunParams, TranscribeStartParams, TranslateParams,
    TranslationParams,
)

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
        "VALIDATION",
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


class WorkbenchService(
    SystemCoreMixin, AppSettingsMixin, AppDiagnosticsMixin, LibraryMixin, StylesMixin,
    BiliAuthMixin, DownloadMixin, TranscribeMixin, SubtitleCoreMixin, SubtitleGlossaryMixin,
    SubtitleOptimizeSplitMixin, SubtitleTranslateMixin, SubtitleExportMixin, SummaryLightMixin,
    SummaryRpcMixin, SummaryJobMixin, SummaryExportMixin, SummaryCollectionMixin,
    PublishResolveMixin, PublishActionsMixin, ClipAnalyzeMixin, ClipAnalyzeChunksMixin,
    ClipCompactRefineMixin, ClipCandidatesMixin, ClipChaptersMixin, ClipCopyCoverMixin,
    ClipExportPlanMixin, ClipExportPlanImplMixin, ClipExportRunMixin, ClipExportJobMixin,
    ClipChaptersExportMixin, ClipNleMixin, ClipFocusMixin, MergeMixin, TaskModesMixin,
):
    def __init__(
        self,
        config_path: str | None = None,
        picker: Callable[[str], str | None] | None = None,
    ) -> None:
        self.started_at = time.time()
        # picker 由桌面层注入（需要 webview 窗口句柄才能弹系统对话框）。
        # 调试模式下为 None，相关接口直接报 UNSUPPORTED。
        self.picker = picker
        # 系统对话框选过的目录落盘在 workbench.json 的 picked_dirs；库内历史任务信任另存集合。
        self._cookie_file: str | None = None

        self.cfg = WorkbenchConfig.load(config_path)
        self._picked_dirs_lock = threading.RLock()
        self._picked_dirs: list[str] = picked_dirs_mod.load_valid(self.cfg.picked_dirs)
        self._trusted_persisted_dirs: set[str] = set()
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
        r.add("job.delete", self.job_delete, IdParams)
        r.add("job.clear", self.job_clear, JobClearParams)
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
        r.add("task_mode.confirm_review", self.task_mode_confirm_review, TaskModeConfirmReviewParams)
        r.add("task_mode.cancel_review", self.task_mode_cancel_review, TaskModeCancelReviewParams)
        r.add("task_mode.step.rerun", self.task_mode_step_rerun, TaskModeStepRerunParams)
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
        r.add("export.queue.retry_software", self.export_queue_retry_software, ExportRetrySoftwareParams)
        r.add("export.queue.change_output", self.export_queue_change_output, ExportChangeOutputParams)

    def dispatch(
        self, method: str, params: Any = None, request_id: str | None = None
    ) -> dict[str, Any]:
        return self.router.dispatch(method, params, request_id)

    EXPORT_FORMATS = ("srt", "ass", "vtt")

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
    def _export_item_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        """执行一条导出队列条目。失败按 ffmpeg_errors 归因后落到条目上。"""
        item_id = str(payload.get("item_id") or "")
        output = str(payload.get("output_path") or "")
        params = dict(payload.get("params") or {})
        force = bool(payload.get("force_software"))
        if self._export_queue.raw(item_id) is None:
            return {"skipped": True, "reason": "队列条目已不存在"}
        encoder = self._encoder_name()
        tmp_out: Path | None = None
        try:
            source = str(params.get("source") or "").strip()
            if not source or not Path(source).is_file():
                raise WBError("NOT_FOUND", "导出源文件不在了", source)
            if not output.strip():
                raise WBError("VALIDATION", "导出输出路径不能为空")
            out_path = Path(output)
            if out_path.is_dir():
                raise WBError("VALIDATION", "输出路径指向了一个目录", output)
            if os.path.normcase(os.path.realpath(source)) == os.path.normcase(os.path.realpath(output)):
                raise WBError("VALIDATION", "输出路径不能与源文件相同", output)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            safe_jid = re.sub(r"[^A-Za-z0-9_-]", "", str(getattr(ctx, "job_id", "") or item_id))[:24] or "tmp"
            tmp_out = out_path.with_name(f"{out_path.stem}.wb-tmp-{safe_jid}{out_path.suffix or '.mp4'}")
            args = exporter.build_args(
                self._ffmpeg.ffmpeg or "ffmpeg",
                src=source,
                dest=str(tmp_out),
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
            size = tmp_out.stat().st_size if tmp_out.is_file() else 0
            if size <= 0:
                raise WBError("PROCESS_FAILED", "导出文件没有生成成功", output)
            os.replace(tmp_out, out_path)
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
            if tmp_out is not None and tmp_out.exists():
                try:
                    tmp_out.unlink()
                except OSError:
                    pass
            self._export_queue.pump()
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
