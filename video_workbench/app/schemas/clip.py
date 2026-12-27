"""RPC request parameter schemas (clip domain)."""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel
from video_workbench.core import chapters_export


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
