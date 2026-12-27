"""Static imports for all WorkbenchService domain handler mixins."""

from __future__ import annotations

from video_workbench.app.handlers.system_core import SystemCoreMixin
from video_workbench.app.handlers.app_settings import AppSettingsMixin
from video_workbench.app.handlers.app_diagnostics import AppDiagnosticsMixin
from video_workbench.app.handlers.library import LibraryMixin
from video_workbench.app.handlers.styles import StylesMixin
from video_workbench.app.handlers.bili_auth import BiliAuthMixin
from video_workbench.app.handlers.download import DownloadMixin
from video_workbench.app.handlers.transcribe import TranscribeMixin
from video_workbench.app.handlers.subtitle_core import SubtitleCoreMixin
from video_workbench.app.handlers.subtitle_glossary import SubtitleGlossaryMixin
from video_workbench.app.handlers.subtitle_optimize_split import SubtitleOptimizeSplitMixin
from video_workbench.app.handlers.subtitle_translate import SubtitleTranslateMixin
from video_workbench.app.handlers.subtitle_export import SubtitleExportMixin
from video_workbench.app.handlers.summary_light import SummaryLightMixin
from video_workbench.app.handlers.summary_rpc import SummaryRpcMixin
from video_workbench.app.handlers.summary_job import SummaryJobMixin
from video_workbench.app.handlers.summary_export import SummaryExportMixin
from video_workbench.app.handlers.summary_collection import SummaryCollectionMixin
from video_workbench.app.handlers.publish_resolve import PublishResolveMixin
from video_workbench.app.handlers.publish_actions import PublishActionsMixin
from video_workbench.app.handlers.clip_analyze import ClipAnalyzeMixin
from video_workbench.app.handlers.clip_analyze_chunks import ClipAnalyzeChunksMixin
from video_workbench.app.handlers.clip_compact_refine import ClipCompactRefineMixin
from video_workbench.app.handlers.clip_candidates import ClipCandidatesMixin
from video_workbench.app.handlers.clip_chapters import ClipChaptersMixin
from video_workbench.app.handlers.clip_copy_cover import ClipCopyCoverMixin
from video_workbench.app.handlers.clip_export_plan import ClipExportPlanMixin
from video_workbench.app.handlers.clip_export_plan_impl import ClipExportPlanImplMixin
from video_workbench.app.handlers.clip_export_run import ClipExportRunMixin
from video_workbench.app.handlers.clip_export_job import ClipExportJobMixin
from video_workbench.app.handlers.clip_chapters_export import ClipChaptersExportMixin
from video_workbench.app.handlers.clip_nle import ClipNleMixin
from video_workbench.app.handlers.clip_focus import ClipFocusMixin
from video_workbench.app.handlers.merge import MergeMixin
from video_workbench.app.handlers.task_modes import TaskModesMixin

__all__ = [
    "SystemCoreMixin",
    "AppSettingsMixin",
    "AppDiagnosticsMixin",
    "LibraryMixin",
    "StylesMixin",
    "BiliAuthMixin",
    "DownloadMixin",
    "TranscribeMixin",
    "SubtitleCoreMixin",
    "SubtitleGlossaryMixin",
    "SubtitleOptimizeSplitMixin",
    "SubtitleTranslateMixin",
    "SubtitleExportMixin",
    "SummaryLightMixin",
    "SummaryRpcMixin",
    "SummaryJobMixin",
    "SummaryExportMixin",
    "SummaryCollectionMixin",
    "PublishResolveMixin",
    "PublishActionsMixin",
    "ClipAnalyzeMixin",
    "ClipAnalyzeChunksMixin",
    "ClipCompactRefineMixin",
    "ClipCandidatesMixin",
    "ClipChaptersMixin",
    "ClipCopyCoverMixin",
    "ClipExportPlanMixin",
    "ClipExportPlanImplMixin",
    "ClipExportRunMixin",
    "ClipExportJobMixin",
    "ClipChaptersExportMixin",
    "ClipNleMixin",
    "ClipFocusMixin",
    "MergeMixin",
    "TaskModesMixin",
]
