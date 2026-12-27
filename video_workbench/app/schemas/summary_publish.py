"""RPC request parameter schemas (summary_publish domain)."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field
from video_workbench.core import note_export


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
