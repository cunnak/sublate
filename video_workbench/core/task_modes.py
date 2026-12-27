"""自定义处理模式：模块目录、前置依赖校验与流水线编排。

这一层只做三件事，别把业务实现抄进来：
1. 模块目录：哪些模块能拼、谁依赖谁、每个模块吃什么参数（MODULE_SPECS）。
2. 校验：用户把模块拖成什么顺序算合法（validate_steps），拖进来时该自动补哪些前置
   （ensure_prerequisites），以及落盘的配置里那批自定义模式是否还站得住
   （validate_config_modes）。
3. 编排：真正按顺序把每个模块跑完（PipelineCoordinator）。

为什么顺序校验要"合并后重置"：merge.run 产出的是**另一条视频**，合并前那条时间轴上的
字幕/总结对它一律无效。所以校验器在遇到 merge.run 时把已完成集合收成只有它自己，
这样"合并 → 转录 → 总结"合法，而"转录 → 合并 → 总结"会因为总结缺转录被拦下——
后者正是最容易让用户困惑的形状：界面上看着都排好了，跑起来总结直接读空字幕。

编排层坚持"一条项目一条线程 + 轮询任务终态"，不引入队列：现有的 JobManager 已经是
唯一的任务执行器，这里再包一层队列会出现两套重试/取消语义，排障时分不清任务到底在谁手里。
"""

from __future__ import annotations

import logging

from video_workbench.core.modes.catalog import MODULE_SPECS, default_params, module_label
from video_workbench.core.modes.catalog_helpers import (
    MODULE_GROUPS,
    MODULE_ORDER,
    _PICKED_SCOPE_MODULES,
    _PICKED_SCOPE_OPTION,
    _PICKED_WITH_HL_SCOPE_OPTION,
    _SEGMENT_ONLY_CLIP_MODULES,
    _bool,
    _build_remaining_step_details,
    _eligible_kinds_for,
    _export_preset,
    _file_audio,
    _number,
    _range,
    _seconds_to_ms,
    _select,
    _serialize_review_context,
    _text,
    _to_bool,
    _tri_bool,
    groups_view,
)
from video_workbench.core.modes.coordinator import PipelineCoordinator
from video_workbench.core.modes.presets import (
    BUILTIN_TASK_MODES,
    DEFAULT_TASK_MODE_ID,
    all_modes,
    builtin_mode,
    modules_view,
)
from video_workbench.core.modes.slots import (
    _MERGED_GROUP_KEY,
    _PIPELINE_PUSH_SECONDS,
    _PIPELINE_SCHEMA_VERSION,
    _SHARED_COLLECTION_KEY,
    _SHARED_DOWNLOAD_KEY,
    _SHARED_MERGE_KEY,
    _SKIP_REASON_LABELS,
    _SUMMARY_KEYS,
    _SYNC_MODULES,
    _extract_project_ids,
    _extract_reused_project_ids,
    _format_batch_stage,
    _job_id,
    _localize_skip_reason,
    _model_ready,
    _model_spec,
    _overall_progress,
    _pipeline_stage,
    _public_pending,
    _public_review,
    _run_toast,
    _slot,
    _slot_contribution,
    _slot_kind,
    _summary_of,
)
from video_workbench.core.modes.tracker import PipelineRunTracker
from video_workbench.core.modes.validation import (
    _err_text,
    ensure_prerequisites,
    normalize_steps,
    validate_config_modes,
    validate_steps,
)

logger = logging.getLogger(__name__)

__all__ = [
    "BUILTIN_TASK_MODES",
    "DEFAULT_TASK_MODE_ID",
    "MODULE_GROUPS",
    "MODULE_ORDER",
    "MODULE_SPECS",
    "PipelineCoordinator",
    "PipelineRunTracker",
    "_MERGED_GROUP_KEY",
    "_PICKED_SCOPE_MODULES",
    "_PICKED_SCOPE_OPTION",
    "_PICKED_WITH_HL_SCOPE_OPTION",
    "_PIPELINE_PUSH_SECONDS",
    "_PIPELINE_SCHEMA_VERSION",
    "_SEGMENT_ONLY_CLIP_MODULES",
    "_SHARED_COLLECTION_KEY",
    "_SHARED_DOWNLOAD_KEY",
    "_SHARED_MERGE_KEY",
    "_SKIP_REASON_LABELS",
    "_SUMMARY_KEYS",
    "_SYNC_MODULES",
    "_bool",
    "_build_remaining_step_details",
    "_eligible_kinds_for",
    "_err_text",
    "_export_preset",
    "_extract_project_ids",
    "_extract_reused_project_ids",
    "_file_audio",
    "_format_batch_stage",
    "_job_id",
    "_localize_skip_reason",
    "_model_ready",
    "_model_spec",
    "_number",
    "_overall_progress",
    "_pipeline_stage",
    "_public_pending",
    "_public_review",
    "_range",
    "_run_toast",
    "_seconds_to_ms",
    "_select",
    "_serialize_review_context",
    "_slot",
    "_slot_contribution",
    "_slot_kind",
    "_summary_of",
    "_text",
    "_to_bool",
    "_tri_bool",
    "all_modes",
    "builtin_mode",
    "default_params",
    "ensure_prerequisites",
    "groups_view",
    "logger",
    "module_label",
    "modules_view",
    "normalize_steps",
    "validate_config_modes",
    "validate_steps",
]
