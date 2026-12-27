"""RPC request parameter schemas (common domain)."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

# 删除/归档一次最多处理多少个项目。1000 条以上要用户先缩小筛选——
# 一个 IN (...) 绑一千个参数是 SQLite 的常规上限，再往上没有现实意义。
MAX_BATCH_PROJECTS = 1000

#: `fs.probe_drop` 一次最多收多少条拖入路径（D14 §14.1）。超过就先报 VALIDATION，
#: 让前端提示"分批拖"——后端再摊平下去只会返回一个必然被条目闸截断的清单。
MAX_DROP_PATHS = 5000

SOURCE_GROUPS = ("local", "unassigned", "other")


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


class JobClearParams(BaseModel):
    scope: str = "terminal"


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


class PeaksParams(BaseModel):
    project_id: str = ""
    refresh: bool = False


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
