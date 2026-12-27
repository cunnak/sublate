"""RPC request parameter schemas (media domain)."""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field, field_validator
from video_workbench.infra import languages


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
