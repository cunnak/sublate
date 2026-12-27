"""RPC request parameter schemas (merge_modes domain)."""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field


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


class TaskModeStepRerunParams(BaseModel):
    pipeline_id: str = ""
    project_id: str = ""
    module: str = ""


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
