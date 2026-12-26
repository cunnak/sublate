"""任务队列：提交、进度、取消、重试（方案书 5.4.1 / 6.3）。

**为什么用线程池而不是 asyncio。** 真正的重活全在外部进程里（yt-dlp、ffmpeg、
faster-whisper），我们做的只是"起进程 + 读 stderr + 汇报进度"——阻塞的 ``readline``
比事件循环更直白。用 asyncio 反而要靠 ``run_in_executor`` 绕一圈回来。

**并发上限按类型分，不按全局。** 下载可以 2 路并行（网络 IO），
转录必须串行（显存只有一份）。用一个全局池会让"两路下载 + 一路转录"
互相排队，明明互不争用。

**取消是协作式的。** 这里只置一个 ``Event``，由 handler 在合适的检查点自己退出。
强行 kill 线程在 Python 里做不到（也没有线程能被安全强杀），
而 ``Popen.terminate()`` 由 handler 负责——它才知道自己起了哪些子进程。
"""

from __future__ import annotations

import contextlib
import logging
import os
import re
import shutil
import threading
import traceback
from collections import deque
from pathlib import Path
from typing import Any, Callable

from video_workbench.app.errors import WBError
from video_workbench.app.events import EventBus
from video_workbench.infra.db import now_iso
from video_workbench.infra.repo import Repo, RepoClosed, new_id
from video_workbench.infra.resources import heavy_concurrency

Handler = Callable[["JobContext", dict[str, Any]], Any]

_LOGGER = logging.getLogger(__name__)

#: 自动化父任务的类型名。**这里是这个名字唯一的出处**：任务中心要认它、注入逻辑要跳过它、
#: 显示名要单独算——三处各抄一份字面量迟早会有一处漏改，而漏改只会表现为"某类任务
#: 突然多出一张孤立卡片"，不会报错。
PIPELINE_JOB_TYPE = "pipeline.run"

#: 写进 ``wb_job.error_message`` 那一列的文本怎么拼。**只有一个出处**。
#:
#: 为什么要拼在这一列：``wb_job`` 只有 ``error_code`` / ``error_message`` 两格，
#: 没有 detail 格（`pragma table_info(wb_job)` 现读），而 detail 里恰恰放着唯一能自修
#: 的那句原文（``finish_reason=length，思考用了 16384 tokens``）。以前只存 message ⇒
#: 总结页读错键、其他页只看见一句「生成失败」，用户连原因都拿不到。拼进这一列
#: = 零 schema 迁移、零事件订阅（``job.finished`` 那条不算：后台跑完时页面可能没开着）。
ERROR_DETAIL_JOINER = " —— "
ERROR_MESSAGE_MAX_CHARS = 600

#: 进度阶段文案 → 语义码。**这是这件事唯一的出处**。
#:
#: 为什么要这张表：stage 那一列存的是**中文成品句**（「第 3/6 段 42%」「下载中 12%」），
#: 前端拿到只能原样显示，切不了语言。语义码是**追加**字段：stage 一个字都不改
#: （既有界面与既有用例按原文比过它），前端认码就本地化、不认就继续显示原文。
#:
#: 三条口径：
#: 1. 表里放的是**阶段名的字面量**，不是正则；带数字的那些（下载中 12%）在
#:    _stage_code 里按前缀 + 后缀拆参数，拆不出来就整串当 job.stage.detail 的
#:    detail 参数带走 —— 宁可让前端拿到原文，也不许在这里编一个错的码。
#: 2. 命中顺序按**从具体到一般**：先整串精确命中，再试带数字的几种形状，最后才是
#:    「阶段名 · 附加原文」。顺序错了不会报错，只会让前端少一段信息，所以顺序本身
#:    是契约：第 3/6 段 42% 若先撞上比例式，就会丢掉百分比。
#: 3. 认不出来就返回 ("", {}) —— 空码表示「这条没有语义码」，前端走原文兜底。
#:    不许回落成某个通用码，那会让「码存在」这件事失去意义。
_STAGE_CODES: dict[str, str] = {
    # -- 下载 --------------------------------------------------------------
    "准备目录": "job.stage.prepare_dir",
    "写入元信息": "job.stage.write_meta",
    "下载中": "job.stage.downloading",
    "完成": "job.stage.done",
    "已完成": "jobs.status.done",
    "失败": "jobs.status.failed",
    "编码失败": "job.stage.encodeFailed",
    "已取消": "jobs.status.canceled",
    # -- 批量下载 ----------------------------------------------------------
    "排队": "job.stage.queued",
    # -- 转录 --------------------------------------------------------------
    "准备音频": "job.stage.prepare_audio",
    "检查缓存": "job.stage.check_cache",
    "命中缓存": "job.stage.cache_hit",
    "加载模型": "job.stage.load_model",
    "转录中": "job.stage.transcribing",
    "写入字幕": "job.stage.write_subtitle",
    # -- 模型 / CUDA -------------------------------------------------------
    "模型就绪": "job.stage.model_ready",
    "下载 CUDA 运行库": "job.stage.cuda_downloading",
    "CUDA 运行库就绪": "job.stage.cuda_ready",
    # -- 字幕优化 / 翻译 ----------------------------------------------------
    "断句中": "job.stage.split_sentences",
    "优化中": "job.stage.optimizing",
    "翻译中": "job.stage.translating",
    # -- 导出 / 烧录 -------------------------------------------------------
    "准备导出": "job.stage.prepare_export",
    "开始导出": "job.stage.export_start",
    "导出": "job.stage.exporting",
    "烧录字幕": "job.stage.burn_subtitle",
    "校验产物": "job.stage.verify_artifact",
    # -- 代理 --------------------------------------------------------------
    "校验代理": "job.stage.verify_proxy",
    "代理就绪": "job.stage.proxy_ready",
    # -- 总结 --------------------------------------------------------------
    "准备素材": "job.stage.prepare_material",
    "分段预读": "job.stage.preread",
    "生成总结": "job.stage.generate",
    "自我批判": "job.stage.critique",
    "按批判修订": "job.stage.revise",
    "整理总览": "job.stage.overview",
    "抽画面帧": "job.stage.grab_frames",
    # -- 合并 / 拼接 -------------------------------------------------------
    "准备精确重编码": "job.stage.prepare_reencode",
    "拼接中": "job.stage.concatenating",
    "快速拼接失败，已切精确重编码": "job.stage.concat_fallback",
    "重编码中": "job.stage.reencoding",
    "校验成片": "job.stage.verify_output",
    # -- 自动化父卡 --------------------------------------------------------
    "待确认合并 · 点击展开处理": "job.stage.waiting_merge",
    # -- 演示任务 ----------------------------------------------------------
    "演示任务": "job.stage.demo",
}

#: 带「X/Y」计数的阶段前缀 → 码。参数名固定 done / total。
_STAGE_RATIO_CODES: dict[str, str] = {
    "排队": "job.stage.queued",
    "下载中": "job.stage.downloading",
    "完成": "job.stage.done",
    "断句中": "job.stage.split_sentences",
    "优化中": "job.stage.optimizing",
    "翻译中": "job.stage.translating",
}

#: 带百分比的阶段前缀 → 码。参数名固定 percent。
_STAGE_PERCENT_CODES: dict[str, str] = {
    "下载中": "job.stage.downloading",
    "演示任务": "job.stage.demo",
}

#: 「第 i/n 段 p%」（精确重编码的片段进度）。
_STAGE_SEGMENT_CODE = "job.stage.segment"
#: 「第 i/n 步 · label p%」（自动化父卡收起态摘要）。
_STAGE_STEP_CODE = "job.stage.step"
#: 「已取消（已完成 a/b 步）」。
_STAGE_CANCELED_CODE = "job.stage.canceled"
#: 「读 N 集总结」。
_STAGE_READ_ITEMS_CODE = "job.stage.read_items"

#: 比例 / 百分比 / 分段那几条的匹配式。写成模块级常量而不是每次现编译：
#: _report 在长任务上每秒被调几十次，逐次 re.compile 是白扔 CPU。
_RE_RATIO = re.compile(r"^(?P<head>[^ ]+) (?P<done>\d+)/(?P<total>\d+)$")
_RE_PERCENT = re.compile(r"^(?P<head>[^ ]+) (?P<percent>\d+(?:\.\d+)?)%$")
_RE_SEGMENT = re.compile(r"^第 (?P<index>\d+)/(?P<total>\d+) 段 (?P<percent>\d+)%$")
_RE_STEP = re.compile(r"^第 (?P<index>\d+)/(?P<total>\d+) 步 · (?P<label>.*) (?P<percent>\d+)%$")
_RE_CANCELED = re.compile(r"^已取消（已完成 (?P<done>\d+)/(?P<total>\d+) 步）$")
_RE_READ_ITEMS = re.compile(r"^读 (?P<count>\d+) 集总结$")
#: 「阶段名 · 附加原文」的分隔符。
_STAGE_DETAIL_SEP = " · "


def _stage_code(stage: str) -> tuple[str, dict[str, Any]]:
    """把一条阶段文案翻成 (码, 参数)。认不出来返回 ("", {})。

    拆解顺序是**从具体到一般**：先试整串精确命中，再试带数字的几种形状
    （分段 / 步 / 取消 / 读集 / 比例 / 百分比），最后试「阶段名 · 附加原文」，
    全落空就是空码。
    """
    exact = _STAGE_CODES.get(stage)
    if exact is not None:
        return exact, {}

    matched = _RE_SEGMENT.match(stage)
    if matched is not None:
        return _STAGE_SEGMENT_CODE, {
            "index": int(matched.group("index")),
            "total": int(matched.group("total")),
            "percent": int(matched.group("percent")),
        }

    matched = _RE_STEP.match(stage)
    if matched is not None:
        return _STAGE_STEP_CODE, {
            "index": int(matched.group("index")),
            "total": int(matched.group("total")),
            "label": matched.group("label"),
            "percent": int(matched.group("percent")),
        }

    matched = _RE_CANCELED.match(stage)
    if matched is not None:
        return _STAGE_CANCELED_CODE, {
            "done": int(matched.group("done")),
            "total": int(matched.group("total")),
        }

    matched = _RE_READ_ITEMS.match(stage)
    if matched is not None:
        return _STAGE_READ_ITEMS_CODE, {"count": int(matched.group("count"))}

    matched = _RE_RATIO.match(stage)
    if matched is not None:
        code = _STAGE_RATIO_CODES.get(matched.group("head"))
        if code is not None:
            return code, {
                "done": int(matched.group("done")),
                "total": int(matched.group("total")),
            }

    matched = _RE_PERCENT.match(stage)
    if matched is not None:
        code = _STAGE_PERCENT_CODES.get(matched.group("head"))
        if code is not None:
            raw_pct = matched.group("percent")
            pct: int | float = float(raw_pct) if "." in raw_pct else int(raw_pct)
            return code, {"percent": pct}

    # 「阶段名 · 附加原文」。保留前半段自己的语义码（head_code），再把附加预览放进
    # detail 参数：这样前端既能把前半段（如 job.stage.transcribing）本地化，又能附带
    # 原文预览，不会把阶段名本身丢掉。
    if _STAGE_DETAIL_SEP in stage:
        head, _, detail = stage.partition(_STAGE_DETAIL_SEP)
        head_code, head_params = _stage_code(head)
        if head_code:
            params = dict(head_params)
            params["detail"] = detail
            return head_code, params

    return "", {}


def stage_semantics(stage: str | None) -> tuple[str, dict[str, Any]]:
    """阶段文案 → (语义码, 参数)。**纯函数**：不读库、不看配置、不抛异常。

    这是 S2-B 的唯一入口：JobContext.progress / JobManager._report 在调用方没显式
    给码时走它，infra.repo 装饰 job.get / job.list 时也走它。三处共用一个纯函数，
    才不会出现「事件里的码和库里的码不一样」这种查不出来的病。

    stage 为空（None 或空串）→ ("", {})：没有阶段就没有语义码，这不是错误，
    是「这一拍只更新了百分比」。
    """
    if not stage:
        return "", {}
    try:
        return _stage_code(str(stage))
    except (TypeError, ValueError):  # pragma: no cover - 纯函数不该抛，兜住脏输入
        return "", {}


#: 失败/取消收尾那一刻要不要往日志文件补一行「为什么」。
#:
#: **默认关**。第 1 步量到的事实（都带命令，写在交付里）决定了这个默认值：
#: `error_message` 那一列**今天已经在库里、界面上已经逐字显示它**，而那一列**不过 `redact`**
#: —— 直接把库文件按字节扫一遍，`sk-` 开头的哨兵原文命中、`***` 不命中。所以「接」并不新增
#: 明文落盘的性质，但也不换来任何新东西：多出来的一份只是同一句话的第二次抄写，
#: 只是这一份反倒过了码。要不要在日志里留一份打过码的收尾原因，是产品决定，
#: 现在由这个开关决定；关掉 = 现状，一个字都不写。
#:
#: 开关每次调用现读环境变量，不缓存到 import（`_parity_strict` 同族理由）。
FAILURE_LOG_ENV = "WB_JOB_FAILURE_LOG"


def failure_log_enabled() -> bool:
    """`WB_JOB_FAILURE_LOG` 设成 1/true/on 才写那一行；没设 = 关。"""
    return str(os.environ.get(FAILURE_LOG_ENV, "")).strip().lower() in {"1", "true", "on"}


def job_log_prefix(job_id: str) -> str:
    """一行任务日志的头。**只有一个出处**，`_log` 与 `_finish` 都用它。

    为什么单拎出来：`log_line` 的前缀是 `%(name)s`（打出来是 `video_workbench.job`），
    **不带 job_id**；id 是 `_log` 那句 `f"[{job_id}] {text}"` 自己拼的。收尾那行要是再手打
    一遍同样的字面量，就等于给「一行任务日志长什么样」立了第二个 owner——两处格式一旦分叉，
    按 `[job_` grep 日志的人只会拿到两种形状。所以这里放一个函数，两处调它，
    想改形状只能改这一处。
    """
    return f"[{job_id}] "


def _detail_tail(detail: Any) -> str:
    """把 detail 收成一行。

    多行的那种是 ``traceback.format_exc()``（``INTERNAL`` 那条），整段留在这里会把
    主文案撑成一屏；栈的最后一条非空行才是「炸在哪」，正文日志里另有全文明细。
    单行的（LLM 那几条都是）原样回去，一个字不改——那句是要给人照着改配置的。
    """
    text = str(detail or "").strip()
    if not text:
        return ""
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    return lines[-1] if len(lines) > 1 else text


def error_message_for_row(error: dict[str, Any] | None) -> str | None:
    """``to_payload()`` 里的 message + detail 收成落库那一句。

    detail 为空时**逐字返回 message**——界面上那八处 ``job.error_message`` 的消费者
    （clips/merge/subtitles/cli/batch）都按这一句显示，取消、恢复这类没有 detail 的
    消息不该被拼出一个尾缀分隔符。
    """
    message = str((error or {}).get("message") or "")
    detail = _detail_tail((error or {}).get("detail"))
    if not detail:
        return message or None
    if not message:
        return detail[:ERROR_MESSAGE_MAX_CHARS]
    room = ERROR_MESSAGE_MAX_CHARS - len(message) - len(ERROR_DETAIL_JOINER)
    if room <= 0:
        return message[:ERROR_MESSAGE_MAX_CHARS]
    return message + ERROR_DETAIL_JOINER + detail[:room]


def exit_conflict_error() -> WBError:
    """「程序正在退出」这句话的唯一 owner。

    ``Repo`` 关库之后每个方法都抛 ``RepoClosed``。放它出去会被 ``rpc.dispatch``
    兜成 ``INTERNAL``，而 ``INTERNAL`` 在 ``RETRYABLE_CODES`` 里 ⇒ 界面把一条注定
    失败的调用标成「可重试」并真的去重试。退出竞态对用户是同一件事，所以
    ``submit()`` 与四个只读/管理入口共用这个码这句话。
    """
    return WBError(
        "CONFLICT",
        "程序正在退出，不再接受新任务",
        msg_code="err.APP_SHUTTING_DOWN",
    )


class JobContext:
    """handler 能看到的一切。刻意只暴露这四件事：

    ``progress`` / ``log`` / ``should_cancel`` / ``payload``。

    不把 Repo、EventBus 递进去，是为了让 handler 无法绕过任务状态机
    直接改自己的状态——那样重试和取消的语义会被 handler 悄悄破坏。
    """

    def __init__(
        self,
        manager: "JobManager",
        job_id: str,
        job_type: str,
        project_id: str | None,
        payload: dict[str, Any],
    ) -> None:
        self.job_id = job_id
        self.job_type = job_type
        self.project_id = project_id
        self.payload = payload
        self._manager = manager

    def progress(
        self,
        value: float | None = None,
        stage: str | None = None,
        speed: str | None = None,
        eta: str | None = None,
        *,
        stage_code: str | None = None,
        stage_params: dict[str, Any] | None = None,
    ) -> None:
        """``value`` 是 0–1 的比例。传 None 表示"只更新阶段文案"。

        ``stage_code`` / ``stage_params`` 是**追加**入参：不给就由
        :func:`stage_semantics` 从 ``stage`` 现推，给就照用（handler 手里有比文案
        更准的信息时走这条）。两种情况下 ``stage`` 原文都一个字不改。
        """
        self._manager._report(
            self.job_id,
            value,
            stage,
            speed,
            eta,
            stage_code=stage_code,
            stage_params=stage_params,
            job_type=self.job_type,
            pipeline_id=str(self.payload.get("pipeline_id") or ""),
        )

    def log(self, line: str) -> None:
        self._manager._log(self.job_id, line)

    def should_cancel(self) -> bool:
        return self._manager._is_canceled(self.job_id)

    def check_cancel(self) -> None:
        """在检查点调用；已取消就抛 CANCELED 让任务正常收尾。"""
        if self.should_cancel():
            raise WBError("CANCELED", "任务已取消")

    # -- 子进程登记 ---------------------------------------------------------
    #
    # handler 把刚起的 Popen 交给这里。取消时由 JobManager 杀整棵进程树：
    # 有些 handler 卡在 `readline`（等 stderr 最后一行）上，光靠检查点根本
    # 走不到——只有从外面把进程杀掉，那条 readline 才会返回。

    def register_process(self, proc: Any) -> None:
        self._manager._register_process(self.job_id, proc)

    def guard_kwargs(self) -> dict[str, Any]:
        """直接扔给 `FFmpeg.run/export_clip/merge_copy` 的两个关键字。"""
        return {"should_cancel": self.should_cancel, "on_proc": self.register_process}


class JobManager:
    def __init__(
        self,
        repo: Repo,
        events: EventBus,
        limits: dict[str, int] | None = None,
        pool_limits: dict[str, int] | None = None,
        default_limit: int = 1,
        tmp_root: str | Path | None = None,
        logger: Callable[[str], None] | None = None,
    ) -> None:
        self.repo = repo
        self.events = events
        self._handlers: dict[str, Handler] = {}
        self._limits: dict[str, int] = dict(limits or {})
        self._default_limit = default_limit
        self._sems: dict[str, threading.BoundedSemaphore] = {}
        # 全局重型池：默认只放一个 heavy（并发 1，WB_HEAVY_CONCURRENCY 可覆盖）。
        # 按池名而不是按类型算——转录和导出抢的是同一份显存/CPU，必须共用一把锁。
        self._pool_limits: dict[str, int] = (
            {"heavy": heavy_concurrency()} if pool_limits is None else dict(pool_limits)
        )
        self._pool_sems: dict[str, threading.BoundedSemaphore] = {}
        self._pools: dict[str, str] = {}
        self._cancel: dict[str, threading.Event] = {}
        self._threads: dict[str, threading.Thread] = {}
        self._procs: dict[str, set[Any]] = {}
        self._logs: dict[str, deque[str]] = {}
        self._lock = threading.Lock()
        self._closed = False
        # 当前线程绑定的自动化流水线 id（栈式，可嵌套）。为什么用线程局部而不是参数：
        # service 里那些业务方法（transcribe_start 等）是既有公开签名，不能为了带上
        # 父任务 id 而改它们——那会把父子关联的成本摊给每一个调用方。
        self._pipeline_local = threading.local()
        # 每个任务的临时目录（`cache/tmp/<job_id>`）：任务收尾时统一删。
        # 传空字符串表示不管（测试里不需要碰真实缓存目录）。
        self.tmp_root = Path(tmp_root) if tmp_root else None
        # 上次进程异常退出留下的 running 任务，开机就标失败，否则会永远卡着
        # 先记下「收拾了几个」，再交给启动恢复去汇总——否则统计永远是 0：
        # 等恢复跑到那一步，库里已经没有 running 的活了。
        self.interrupted = self.repo.job_mark_interrupted()
        # 任务日志同时落盘：界面上关掉抽屉，日志还得留得住（用户回头要看"为什么失败"）
        self._logger = logger
        self._finish_listeners: list[Callable[[str, dict[str, Any]], None]] = []

    # ------------------------------------------------------------- 注册

    def add_finish_listener(
        self, listener: Callable[[str, dict[str, Any]], None]
    ) -> None:
        """注册任务终态监听器（参数：job_id、job 行快照）；异常被隔离，不影响收尾。"""
        self._finish_listeners.append(listener)

    def register(
        self,
        job_type: str,
        handler: Handler,
        limit: int | None = None,
        pool: str | None = None,
    ) -> None:
        """一个类型一个 handler。重复注册覆盖——同名类型有两个实现是设计错误，不是特性。

        pool 只在 pool_limits 里声明过的池名才生效；拼错/未知池名按无池处理，
        不能让一个字符串打崩整个任务注册表。
        """
        self._handlers[job_type] = handler
        if limit is not None:
            self._limits[job_type] = max(1, int(limit))
            self._sems.pop(job_type, None)
        if pool is not None and pool in self._pool_limits:
            self._pools[job_type] = pool
        else:
            self._pools.pop(job_type, None)

    def _sem(self, job_type: str) -> threading.BoundedSemaphore:
        # 延迟创建：注册顺序不影响并发上限
        with self._lock:
            sem = self._sems.get(job_type)
            if sem is None:
                sem = threading.BoundedSemaphore(self._limits.get(job_type, self._default_limit))
                self._sems[job_type] = sem
            return sem

    def _pool_sem(self, pool: str) -> threading.BoundedSemaphore:
        # 池信号量按池名共享：不同类型同属 heavy 时共用一把，默认 1 路
        with self._lock:
            sem = self._pool_sems.get(pool)
            if sem is None:
                sem = threading.BoundedSemaphore(self._pool_limits.get(pool, 1))
                self._pool_sems[pool] = sem
            return sem

    # ------------------------------------------------------------- 父子关联

    @contextlib.contextmanager
    def bind_pipeline(self, pipeline_id: str):
        """在 with 块内把当前线程绑到某条流水线上，退出时恢复原值。

        **栈式而不是单值**：一条流水线自己也可能在绑定状态下再起子流水线
        （合并后成片的那套步骤），单值会让内层退出时把外层一起清掉，
        于是内层之后提交的任务全都逃出父卡。空字符串表示"这一层不绑"，
        照旧压栈——它挡住的是外层的值，这正是嵌套时想要的效果。
        """
        stack = getattr(self._pipeline_local, "stack", None)
        if stack is None:
            stack = []
            self._pipeline_local.stack = stack
        stack.append(str(pipeline_id or "").strip())
        try:
            yield str(pipeline_id or "").strip()
        finally:
            if stack:
                stack.pop()

    def current_pipeline(self) -> str:
        """当前线程最内层的绑定；没有就返回空串。"""
        stack = getattr(self._pipeline_local, "stack", None)
        if not stack:
            return ""
        return str(stack[-1] or "")

    # ------------------------------------------------------------- 提交

    def submit(
        self,
        job_type: str,
        project_id: str | None = None,
        payload: dict[str, Any] | None = None,
        *,
        pool: str | None = None,
        job_id: str = "",
    ) -> dict[str, Any]:
        """提交一条任务；pool 可按单条任务临时改走哪个并发池。

        传入 job_id 只有一种场景：父卡要先落库、子任务号又必须写在父卡里
        （自动化流水线的 download.batch）。调用方先自己取一个号交给父任务，
        再用同一个号提交，父子两边的 job_id 从第一刻起就是同一串字符。

        - 默认（None）沿用 register(pool=...) 登记的池；
        - 传空串显式不走池（临时跳过注册时绑定的并发池）；
        - 其它名字必须是已配置的池，写错按无池处理——单条任务的笔误不该把活卡死。
        """
        if job_type not in self._handlers:
            raise WBError("UNSUPPORTED", f"未知任务类型：{job_type}")
        with self._lock:
            if self._closed:
                raise exit_conflict_error()

        # 池在提交时定死：之后改登记表也不影响已提交任务排的是哪条队。
        if pool is None:
            effective_pool: str = self._pools.get(job_type) or ""
        elif pool == "":
            effective_pool = ""
        else:
            effective_pool = pool if pool in self._pool_limits else ""

        wanted_id = str(job_id or "").strip()
        job_id = wanted_id or new_id("job")
        # 复制一份再注入：调用方可能在复用同一个 payload 字典（retry 直接拿库里那份），
        # 就地改它等于悄悄改写历史记录。
        body = dict(payload or {})
        if job_type != PIPELINE_JOB_TYPE and "pipeline_id" not in body:
            bound = self.current_pipeline()
            if bound:
                body["pipeline_id"] = bound
        try:
            job = self.repo.job_create(job_id, job_type, project_id, body)
        except RepoClosed:
            # 与上面那个 _closed 检查是同一条竞态的另一半：检查通过之后、写库之前
            # 连接被关掉。对界面来说两种情况都是「程序正在退出」。
            raise exit_conflict_error() from None
        thread = threading.Thread(
            target=self._run,
            args=(job_id, job_type, project_id, body, effective_pool),
            name=f"wb-job-{job_type}-{job_id[-4:]}",
            daemon=True,
        )
        # 事件必须在 start() 之前发（界面靠它插第一行），但不能在 _lock 里发：
        # emit_now 会走到 EventBus 自己的锁，两把锁叠在一起是白送的死锁面。
        created_row = dict(job)
        pipeline_id_text = str(body.get("pipeline_id") or "").strip()
        if pipeline_id_text:
            created_row["pipeline_id"] = pipeline_id_text
        self.events.emit_now("job.created", {"job": created_row})

        # 登记与 start() 必须在同一个临界区：shutdown() 也在这把锁里拍快照。
        # 拆成两段就会出现「已登记、没起来」的线程被 join（RuntimeError），
        # 或者「起来了、没登记」的线程从快照后面溜过去（跑到 repo.close() 之后）。
        with self._lock:
            if self._closed:
                # 上面那次检查之后、这里登记之前 shutdown() 已经开跑：这条线程
                # 不在它的快照里，起来就没人 kill/join。库里那行留给下次启动的
                # job_mark_interrupted() 收，不在这里加第二条清理路径。
                raise exit_conflict_error()
            self._cancel[job_id] = threading.Event()
            self._threads[job_id] = thread
            thread.start()
        return job

    def submit_batch(
        self,
        job_type: str,
        project_id: str | None = None,
        payloads: list[dict[str, Any]] | None = None,
        *,
        batch_id: str = "",
    ) -> list[dict[str, Any]]:
        """一次提交一串同类型任务，返回按提交顺序排的 job 列表。

        并发由该类型的信号量管（导出是 2）：这里**不**做聚合进度，也不做"全成功才算
        成功"——批量导出里一条失败不该把另外两条标成失败，界面按行看状态才对。
        需要把一批认出来，就给 ``batch_id``：它会并进每个 payload，``job.list`` 里能筛。
        """
        if job_type not in self._handlers:
            raise WBError("UNSUPPORTED", f"未知任务类型：{job_type}")
        jobs: list[dict[str, Any]] = []
        for payload in payloads or []:
            body = dict(payload or {})
            if batch_id:
                body["batch_id"] = batch_id
            jobs.append(self.submit(job_type, project_id, body))
        return jobs

    # ------------------------------------------------------------- 执行

    def _run(
        self,
        job_id: str,
        job_type: str,
        project_id: str | None,
        payload: dict[str, Any],
        pool_name: str | None = None,
    ) -> None:
        type_sem = self._sem(job_type)
        # None 是「调用方没指定」的老路径，沿用登记表；空串是显式不走池，
        # 不能再被登记表兜回去，否则 submit(pool="") 等于没写。
        if pool_name is None:
            pool_name = self._pools.get(job_type)
        pool_sem = self._pool_sem(pool_name) if pool_name else None

        # 两层锁的获取顺序固定为 type_sem -> pool_sem，所有任务一致，避免死锁。
        # 两个 acquired 标志保证 finally 只释放真的拿到的那一层：取消发生在等锁
        # 途中时盲目释放会让 BoundedSemaphore 计数虚增，之后所有并发闸都失效。
        acquired_type = False
        acquired_pool = False
        try:
            # 等信号量期间也允许取消：排队中被取消，不该等到轮到它才响应
            while not type_sem.acquire(timeout=0.2):
                if self._is_canceled(job_id) or self._closed:
                    self._finish(
                        job_id, "canceled", {"code": "CANCELED", "message": "排队期间被取消"}
                    )
                    return
            acquired_type = True

            if pool_sem is not None:
                # 重型池排队同样每 0.2s 看一眼取消：不能阻塞在 acquire() 上一直等
                while not pool_sem.acquire(timeout=0.2):
                    if self._is_canceled(job_id) or self._closed:
                        self._finish(
                            job_id,
                            "canceled",
                            {"code": "CANCELED", "message": "排队期间被取消"},
                        )
                        return
                acquired_pool = True

            ctx = JobContext(self, job_id, job_type, project_id, payload)
            with self._lock:
                self._logs.setdefault(job_id, deque(maxlen=200))
            if self._is_canceled(job_id):
                self._finish(job_id, "canceled", {"code": "CANCELED", "message": "任务已取消"})
                return

            try:
                self.repo.job_update(
                    job_id, status="running", started_at=now_iso(), error_code=None
                )
            except RepoClosed:
                # 连接已关（退出竞态）：这条任务不会再跑了，收尾那一腿自己会跳过写库。
                self._finish(
                    job_id,
                    "canceled",
                    {"code": "CANCELED", "message": "程序正在退出，任务没有开始"},
                )
                return
            self.events.emit_now(
                "job.updated",
                {
                    "id": job_id,
                    "status": "running",
                    "type": job_type,
                    "pipeline_id": str((payload or {}).get("pipeline_id") or ""),
                    "stage": None,
                    "progress": 0,
                },
            )

            handler = self._handlers[job_type]
            result = handler(ctx, payload)
            if self._is_canceled(job_id):
                # handler 没在检查点退出就返回了：按取消处理，别把半成品当成功
                self._finish(job_id, "canceled", {"code": "CANCELED", "message": "任务已取消"})
            else:
                self._finish(job_id, "succeeded", None, result=result)
        except WBError as exc:
            status = "canceled" if exc.code == "CANCELED" else "failed"
            partial_result = (
                exc.detail if exc.code == "ALL_FAILED" and isinstance(exc.detail, dict) else None
            )
            self._finish(job_id, status, exc.to_payload(), result=partial_result)
        except Exception as exc:  # noqa: BLE001 - 任何未捕获异常都必须落到任务状态上
            detail = traceback.format_exc()
            self._finish(
                job_id,
                "failed",
                {
                    "code": "INTERNAL",
                    "message": str(exc) or exc.__class__.__name__,
                    "detail": detail,
                },
            )
        finally:
            if acquired_pool:
                pool_sem.release()
            if acquired_type:
                type_sem.release()
            with self._lock:
                self._threads.pop(job_id, None)
                self._cancel.pop(job_id, None)

    def _finish(
        self,
        job_id: str,
        status: str,
        error: dict[str, Any] | None,
        result: Any = None,
    ) -> None:
        # 失败/取消时把日志尾巴留在库里：程序关掉之后日志就没了，
        # 而用户回头要看的恰恰是"为什么失败"。成功不必存（占地方、也没人看）。
        with self._lock:
            lines = list(self._logs.pop(job_id, ()) or ())
            self._procs.pop(job_id, None)
        if status != "succeeded" and lines:
            # 先把攒着的日志发出去，避免"任务已失败但日志还差最后几行"
            self.events.flush_logs()
            merged = dict(result) if isinstance(result, dict) else {}
            merged["log"] = lines
            result = merged

        # 失败/取消那一刻，把「为什么」补进行日志文件。默认关，见 `FAILURE_LOG_ENV` 那段。
        #
        # 这一行刻意不新增任何 owner：句子从 `error_message_for_row` 拿（多行的 detail
        # 已经由 `_detail_tail` 收成最后一条非空行 ⇒ **恒一个物理行**，不是我手塞 traceback
        # 原文拼出来的），脱敏从 `log_line` 体内的 `redact` 拿，前缀从 `job_log_prefix` 拿。
        # 在这三处再各写一遍，就是第二个 owner——那份明细本来就在 `error_message` 列里。
        if status != "succeeded" and self._logger is not None and failure_log_enabled():
            reason = error_message_for_row(error) or "（无错误文案）"
            code = (error or {}).get("code") or "-"
            try:
                self._logger(f"{job_log_prefix(job_id)}任务收尾 {status} code={code} → {reason}")
            except Exception:  # 与 `_log` 同一口径：日志不能反过来把任务搞挂
                pass

        payload = {
            "status": status,
            "finished_at": now_iso(),
            "result": result,
            "error_code": (error or {}).get("code"),
            "error_message": error_message_for_row(error),
        }
        if status == "succeeded":
            payload["progress"] = 1.0
        # 退出竞态：shutdown() 的 join 有超时，超时后连接可能已经被关。此时写库必然抛
        # sqlite3.ProgrammingError: Cannot operate on a closed database，而那个异常会把整个
        # 任务线程带着 traceback 打死（全量回归里表现为一条 PytestUnhandledThreadException
        # Warning，真正的损失是「失败原因没写进库」）。跳过写库，把没写成的那件事写进日志。
        # 库里那一行留在 running，下次开机由 job_mark_interrupted 标成 INTERRUPTED——
        # 那本来就是「上次退出时没跑完」的既定语义，不需要第二条 owner。
        job: dict[str, Any] = {}
        try:
            self.repo.job_update(job_id, **payload)
            job = self.repo.job_get(job_id) or {}
        except RepoClosed:
            if self._logger is not None:
                try:
                    self._logger(
                        f"{job_log_prefix(job_id)}收尾没写进库（程序正在退出）："
                        f"status={status} code={(error or {}).get('code') or '-'}"
                    )
                except Exception:  # noqa: BLE001 - 日志不能反过来把退出路径搞挂
                    pass
            _LOGGER.warning(
                "任务 %s 收尾时数据库已关闭，状态没写进库（status=%s code=%s）",
                job_id,
                status,
                (error or {}).get("code"),
            )
        # 完成是状态跃迁，必须立即发，不节流
        self._clean_tmp(job_id)
        finished_payload: dict[str, Any] = {
            "id": job_id,
            "status": status,
            "type": str(job.get("type") or ""),
            "pipeline_id": str(job.get("pipeline_id") or ""),
            "result": result,
            "error": error,
            "error_code": (error or {}).get("code") or "",
            "msg_code": (error or {}).get("msg_code") or "",
            "msg_params": (error or {}).get("msg_params") or {},
            "job": job,
        }
        if isinstance(job, dict):
            if finished_payload["msg_code"]:
                job["msg_code"] = finished_payload["msg_code"]
            if finished_payload["msg_params"]:
                job["msg_params"] = finished_payload["msg_params"]
        for listener in list(self._finish_listeners):
            try:
                listener(job_id, job)
            except Exception:  # noqa: BLE001 - 监听器异常不得阻断其它监听器
                _LOGGER.warning("任务 %s 终态监听器执行失败", job_id, exc_info=True)
        self.events.emit_now("job.finished", finished_payload)

    def _clean_tmp(self, job_id: str) -> None:
        """删这个任务自己的临时目录。

        `cache/tmp/<job_id>` 里是拼接清单、中间音频这类东西——留在盘上没人清，
        用户过几个月发现缓存目录几个 G。删失败不算任务失败（可能有句柄没释放），
        但下一次启动的 sweep 还会再删一次。
        """
        if self.tmp_root is None:
            return
        target = self.tmp_root / job_id
        try:
            shutil.rmtree(target, ignore_errors=True)
        except Exception:  # noqa: BLE001 - 清理是尽力而为
            pass

    # ------------------------------------------------------------- 进度

    def _report(
        self,
        job_id: str,
        value: float | None,
        stage: str | None,
        speed: str | None = None,
        eta: str | None = None,
        *,
        stage_code: str | None = None,
        stage_params: dict[str, Any] | None = None,
        job_type: str = "",
        pipeline_id: str = "",
    ) -> None:
        progress = None if value is None else max(0.0, min(1.0, float(value)))
        # 语义码与阶段原文是两件事：原文照旧落 stage 那一列（界面按它显示），
        # 码只**跟着事件走**，不写库 —— 库里的阶段列是既有契约，加一列要迁移，
        # 而 job.get / job.list 那两条读路径由 repo 装饰时现推同一个纯函数，
        # 两边算出来的码因此永远一致（这是"不写库"仍然正确的前提）。
        code = stage_code
        params = stage_params
        if code is None and stage is not None:
            code, derived = stage_semantics(stage)
            if params is None:
                params = derived
        code = code or ""
        params = dict(params) if params else {}
        fields: dict[str, Any] = {}
        if progress is not None:
            fields["progress"] = progress
        if stage is not None:
            fields["stage"] = stage
        if fields:
            try:
                self.repo.job_update(job_id, **fields)
            except RepoClosed:
                # 进度是可丢的（真值在事件里），不值得为一个正在退出的进程抛出去；
                # 抛出去会变成 handler 的 INTERNAL 失败，比丢一条进度更误导。
                return
        self.events.emit(
            "job.updated",
            {
                "type": job_type,
                "pipeline_id": pipeline_id,
                "id": job_id,
                "status": "running",
                "stage": stage,
                "progress": progress,
                "speed": speed,
                "eta": eta,
                "stage_code": code,
                "stage_params": params,
            },
            key=job_id,
        )

    def _log(self, job_id: str, line: str) -> None:
        # 日志每条都要到（用户会复制它排错），所以不节流；靠 handler 自己控制频率
        text = str(line)
        with self._lock:
            bucket = self._logs.get(job_id)
            if bucket is not None:
                bucket.append(text)
        # 攒批（默认 200ms 一条事件）：一次任务每秒几十行 stderr，
        # 逐行推等于把 UI 线程耗在序列化上。见 `events.EventBus.log`。
        self.events.log(job_id, text)
        if self._logger is not None:
            try:
                self._logger(f"{job_log_prefix(job_id)}{text}")
            except Exception:  # 日志不能反过来把任务搞挂
                pass

    # ------------------------------------------------------------- 控制

    def _is_canceled(self, job_id: str) -> bool:
        event = self._cancel.get(job_id)
        return bool(event and event.is_set())

    def _register_process(self, job_id: str, proc: Any) -> None:
        with self._lock:
            self._procs.setdefault(job_id, set()).add(proc)

    def _kill_processes(self, job_id: str) -> int:
        """杀掉这个任务还活着的子进程（整棵树）。返回杀了几个。

        只置 Event 是不够的：handler 可能正卡在 `for line in proc.stdout` 里，
        要等子进程出口才醒——而子进程正是那个要跑十分钟的东西。
        """
        from video_workbench.core.downloader import kill_tree

        with self._lock:
            procs = list(self._procs.get(job_id, ()))
        killed = 0
        for proc in procs:
            try:
                if proc.poll() is not None:
                    continue
                kill_tree(int(proc.pid))
                killed += 1
            except Exception:  # noqa: BLE001 - 进程可能刚好自己退了
                continue
        return killed

    def _read_job(self, job_id: str) -> dict[str, Any] | None:
        """读一条任务记录。库已关（程序正在退出）时按「程序正在退出」报。

        与 submit() 里那条 RepoClosed 是同一条竞态：关窗瞬间界面上还点得动，
        该看到的是 CONFLICT（不可重试），而不是带 retryable=True 的 INTERNAL。
        """
        try:
            return self.repo.job_get(job_id)
        except RepoClosed:
            raise exit_conflict_error() from None

    def _write_job(self, job_id: str, **fields: Any) -> None:
        """写一条任务记录，库已关时同上。"""
        try:
            self.repo.job_update(job_id, **fields)
        except RepoClosed:
            raise exit_conflict_error() from None

    def cancel(self, job_id: str) -> dict[str, Any]:
        job = self._read_job(job_id)
        if not job:
            raise WBError("NOT_FOUND", "任务不存在")
        if job["status"] in ("succeeded", "failed", "canceled"):
            return job  # 已结束：幂等返回，不报错
        event = self._cancel.get(job_id)
        if event is not None:
            event.set()
        self._kill_processes(job_id)
        self._write_job(job_id, cancel_requested=True)
        return self._read_job(job_id) or job

    def retry(self, job_id: str) -> dict[str, Any]:
        """重试 = 用同样的类型和 payload 起一个新任务。

        不复活原记录：历史失败记录本身有价值（同一素材反复失败说明素材有问题），
        覆盖掉就看不到这个信号了。
        """
        job = self._read_job(job_id)
        if not job:
            raise WBError("NOT_FOUND", "任务不存在")
        if job["status"] in ("queued", "running"):
            raise WBError("CONFLICT", "任务正在进行中，不能重试")
        payload = dict(job.get("payload") or {})
        if job["type"] != PIPELINE_JOB_TYPE:
            # 单步重试必须留在原流水线里：payload 里那个 pipeline_id 跟着走，
            # 否则重试出来的新任务在「全部」视图里会变成第二张孤立卡片。
            pipeline_id = str(payload.get("pipeline_id") or "") or self.current_pipeline()
            if pipeline_id:
                payload["pipeline_id"] = pipeline_id
        new_job = self.submit(job["type"], job.get("project_id"), payload)
        self._write_job(new_job["id"], attempts=int(job.get("attempts") or 0) + 1)
        # 回读再返回：submit 的快照是"加 attempt 之前"的，直接把旧字典交出去，
        # 界面会显示"第 0 次重试"，而库里其实是第 1 次。
        return self._read_job(new_job["id"]) or new_job

    def get(self, job_id: str) -> dict[str, Any]:
        job = self._read_job(job_id)
        if not job:
            raise WBError("NOT_FOUND", "任务不存在")
        return job

    def list(self, statuses: list[str] | None = None, limit: int = 50) -> list[dict[str, Any]]:
        try:
            return self.repo.job_list(statuses, limit)
        except RepoClosed:
            raise exit_conflict_error() from None

    def shutdown(self) -> None:
        """停止接受新任务，并给在跑的任务一点时间收尾。

        **光置 cancel event 是不够的**：handler 常卡在 `for line in proc.stdout` 上，
        要等子进程出口才醒——而子进程正是那个要跑十分钟的东西。所以这里和 `cancel()`
        一样要把子进程杀掉，否则下面那个 join 每次都会超时，连接随后被关掉，
        收尾那一腿就撞上「closed database」。

        `_closed` / `_cancel` / `_threads` 三处写入全在 `self._lock` 里（`submit()`
        也在同一把锁里登记并 `start()`），所以这里拍快照既不会撞上「dictionary changed
        size during iteration」，也捞不到一条还没 start 的线程（那会让 `join()` 抛
        `RuntimeError`）。杀进程与 join 一律放在锁外：join 要等 handler 收尾，握着锁等
        它就会把并发进来的 `submit()` 一起卡死。
        """
        with self._lock:
            self._closed = True
            events = list(self._cancel.values())
            job_ids = list(self._threads)
            threads = list(self._threads.values())
        for event in events:
            event.set()
        for job_id in job_ids:
            self._kill_processes(job_id)
        # 给 handler 一点时间走完 except/finally，避免退出时把库写坏
        for thread in threads:
            try:
                thread.join(timeout=2.0)
            except RuntimeError:
                # 理论上到不了这里（登记与 start() 是同一个临界区）。留这一层是因为
                # shutdown() 在退出路径上，它自己抛异常会把 events.close() /
                # repo.close() 一起跳过——那正是这条缺陷最初的形态。
                continue
