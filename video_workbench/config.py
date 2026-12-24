"""配置装载、应用与回写（D2.1：单文件 workbench.json）。

唯一真源：默认配置就是 ~/.video-workbench/workbench.json（顶层带 schema_version）。
Workbench 不再继承旧项目的 config 模块，也不再生成、更新或回写 config.yaml。
旧 YAML 只在首次导入时被**只读**解析，随后一次性原子落盘为 JSON；旧家
~/.bili-scribe/ 一个字节都不写。

三个流向：

1. 装载：JSON -> dataclass。未知键只记键名（logger.warning + cfg.foreign_keys）并
   跳过，绝不阻断启动；严格字段校验只发生在 apply() / apply_desktop_prefs() /
   validate()。
2. 应用：设置页提交的值 -> 原地修改 dataclass。必须原地改，因为 AppState、采集器、
   发布器都持有同一个对象引用，替换对象会让它们继续用旧值。
3. 回写：dataclass -> 单个 JSON。.tmp + os.replace 原子替换，不产生 .yaml / .bak /
   残留临时文件。
"""

from __future__ import annotations

import copy
import dataclasses
import hashlib
import json
import logging
import os
import re
from dataclasses import dataclass, field
from dataclasses import fields as dataclass_fields
from pathlib import Path
from typing import Any, ClassVar, get_args, get_type_hints

import yaml

from video_workbench.app.errors import WBError
from video_workbench.core import task_modes as task_modes_mod
from video_workbench.core import clip_presets as clip_presets_mod

logger = logging.getLogger(__name__)

#: 单文件配置的 schema 版本。migrate_config 负责把任何旧形状归一到这个版本。
CONFIG_SCHEMA_VERSION = 1

#: 单文件配置名。默认主配置 = default_home() / CONFIG_FILE_NAME。
CONFIG_FILE_NAME = "workbench.json"

#: 旧 sidecar 文件名（只读迁移来源，v0.8.0 短暂用过，只有 llm 三键）。
LEGACY_LLM_EXT_NAME = "workbench.llm.json"

#: 旧 YAML 配置名（只读迁移来源）。
LEGACY_CONFIG_NAME = "config.yaml"

# 必须在模块层定义：dataclass 的 class 属性访问拿到的是 default_factory
# 函数本身，不是列表，直接引用会踩坑。
DEFAULT_SUBTITLE_LANGS = ["zh-CN", "zh-Hans", "zh-Hant", "ai-zh"]

# 改了之后需要重启才生效的段落
NEEDS_RESTART = ("server",)

# 可选皮肤。ui.skin 与 desktop.skin 都直接持久化这四个值，不再做兼容投影。
SKIN_KEYS = ("studio", "ark", "exhibition", "system")
DESKTOP_SKINS = SKIN_KEYS

#: 界面语言白名单：设置页只提供这两项，apply/put 时后端再挡一次。
APP_LANGUAGES = ("zh-CN", "en-US")

#: 总结输出语言白名单。前两个是**解析指令**（跟界面 / 跟素材），后两个是确定值。
#: 放在配置层是因为 validate() 要校验它，而 core 层反向依赖配置是允许的方向。
SUMMARY_LANGUAGES = ("follow_ui", "source", "zh-CN", "en-US")

#: 英文界面首启时的字幕语言偏好：英文在前，中文仍留在候选里（用户可能就在看中文视频）。
DEFAULT_SUBTITLE_LANGS_EN = ("en", "en-US", "en-GB", "zh-CN", "zh-Hans")

#: 首启语言探测的环境变量覆盖名。存在的理由只有一个：让测试与 CI 能确定性地
#: 注入语言，而不必去改宿主机注册表或 mock ctypes。
DEFAULT_LANGUAGE_ENV = "WB_DEFAULT_LANGUAGE"

#: download.cookies_from 的浏览器名（yt-dlp --cookies-from-browser 支持的集合）。
COOKIES_FROM_BROWSERS = (
    "brave",
    "chrome",
    "chromium",
    "edge",
    "firefox",
    "opera",
    "safari",
    "vivaldi",
    "whale",
)

#: download.cookies_from 的允许值：本地凭据 / 自动 / 不用 / 浏览器名。
COOKIES_FROM_VALUES = ("local", "auto", "none", *COOKIES_FROM_BROWSERS)

# 仅密钥可以从环境变量覆盖。先读新名，空则回落旧名（只读兼容）。
ENV_API_KEY = "VIDEO_WORKBENCH_API_KEY"
LEGACY_ENV_API_KEY = "BILI_SCRIBE_API_KEY"

# 服务商协议。现在只实现 OpenAI 兼容那一套（POST {base_url}/chat/completions）。
PROVIDER_PROTOCOLS = ("openai",)

# 服务商执行档：同一批参数在三种部署形态下的合理默认。
PROVIDER_PROFILES = ("cloud_standard", "cloud_high", "local")

# 思考模式。auto = 不发送任何相关参数；off / on = 显式开关。
THINKING_MODES = ("auto", "off", "on")

# requests 支持的代理协议。写错的话错误会延后到真正调用模型时才出现，所以提前挡。
PROXY_SCHEMES = ("http", "https", "socks4", "socks5", "socks5h")

# 关思考的协议。不同 OpenAI 兼容网关的参数名不一样。
THINKING_PROTOCOLS = (
    "auto",
    "enable_thinking",
    "chat_template",
    "reasoning_effort",
    "reasoning_budget",
)


def default_home() -> Path:
    """默认配置家。必须在调用时算：测试会 monkeypatch HOME / USERPROFILE。"""
    return Path.home() / ".video-workbench"


def legacy_home() -> Path:
    """bili-scribe 的旧家：只读迁移来源，任何情况下都不写。"""
    return Path.home() / ".bili-scribe"


def default_config_path() -> Path:
    """默认主配置路径（惰性求值，不落 import 期常量）。"""
    return default_home() / CONFIG_FILE_NAME


def detect_os_language() -> str:
    """探测宿主机界面语言，只返回 ``APP_LANGUAGES`` 里的两个值之一。

    三层来源，越靠前越可信：

    1. 环境变量 ``WB_DEFAULT_LANGUAGE``：存在的唯一目的是让测试与 CI 能确定性地
       注入语言。按 `zh` 前缀判中文，其余一律英文。
    2. Windows 的 ``GetUserDefaultUILanguage()``：它给的是主语言 ID，
       低 10 位（``& 0x3FF``）为 ``0x04`` 就是中文（含 zh-Hans/zh-Hant/zh-TW）。
       不用 ``GetUserDefaultLocaleName``：那个要预分配缓冲区再二次调用，而这里
       只需要二分，成本不该花在编码细节上。
    3. ``locale.getlocale()``：非 Windows 平台与 ctypes 不可用时的回落。

    都拿不到就返回 ``"zh-CN"``：这个函数只在**首次启动**决定默认值，判错时用户
    在设置页改一次即可；反过来把它默认成英文会让既有的中文用户开局就撞一脸英文。
    """
    override = (os.environ.get(DEFAULT_LANGUAGE_ENV) or "").strip()
    if override:
        return "zh-CN" if override.lower().startswith("zh") else "en-US"
    try:
        import ctypes

        lang_id = int(ctypes.windll.kernel32.GetUserDefaultUILanguage())  # type: ignore[attr-defined]
        return "zh-CN" if (lang_id & 0x3FF) == 0x04 else "en-US"
    except Exception:  # noqa: BLE001 - 非 Windows / 无 ctypes 都走回落
        pass
    try:
        import locale

        name = str(locale.getlocale()[0] or "").strip()
    except Exception:  # noqa: BLE001 - locale 探测失败不该拦住启动
        name = ""
    if name:
        return "zh-CN" if name.lower().startswith("zh") else "en-US"
    return "zh-CN"


def legacy_config_path() -> Path:
    """旧 bili-scribe 的 YAML 路径（只读）。"""
    return legacy_home() / LEGACY_CONFIG_NAME


def _points_into_legacy_home(raw: str) -> bool:
    """判断一个 storage 路径是否落在旧家 ~/.bili-scribe 里面（含旧家本身）。"""
    text = os.path.expanduser(os.path.expandvars(str(raw or "").strip()))
    if not text:
        return False
    path = Path(os.path.abspath(text))
    root = Path(os.path.abspath(str(legacy_home())))
    return path == root or root in path.parents


def _reroot_legacy_storage(storage: StorageConfig) -> None:
    """旧 YAML 搬家时，把仍指向旧家的库/密钥/缓存路径重定到新家默认。

    只改真正指向 legacy_home 的三项；用户写在别处的绝对路径原样保留。
    """
    if _points_into_legacy_home(storage.db_path):
        storage.db_path = "~/.video-workbench/wb.db"
    if _points_into_legacy_home(storage.key_path):
        storage.key_path = "~/.video-workbench/key.bin"
    if _points_into_legacy_home(storage.cache_root):
        storage.cache_root = "~/.video-workbench/cache"


def __getattr__(name: str) -> Any:
    """旧常量名的惰性兼容：值仍然随 HOME / USERPROFILE 变化，不是 import 期快照。"""
    if name == "DEFAULT_HOME":
        return default_home()
    if name == "DEFAULT_CONFIG_PATH":
        return default_config_path()
    if name == "LEGACY_HOME":
        return legacy_home()
    if name == "LEGACY_CONFIG_PATH":
        return legacy_config_path()
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def _expand(path: str) -> str:
    return os.path.expanduser(str(path))


# =========================================================== 配置段落


@dataclass
class ServerConfig:
    host: str = "127.0.0.1"
    port: int = 8818


@dataclass
class FramesConfig:
    """全片抽帧（画面）。默认开：成本极低，且能读到字幕里没有的图表信息。"""

    enabled: bool = True
    max_frames: int = 12
    quality: int = 85


@dataclass
class DanmakuConfig:
    enabled: bool = True
    also_with_subtitle: bool = False
    max_items: int = 800
    hot_items: int = 200
    sample_items: int = 200


@dataclass
class CollectConfig:
    prefer_subtitle_lang: list[str] = field(default_factory=lambda: list(DEFAULT_SUBTITLE_LANGS))
    include_platform_summary: bool = True
    danmaku: DanmakuConfig = field(default_factory=DanmakuConfig)
    frames: FramesConfig = field(default_factory=FramesConfig)


@dataclass
class LlmTasksConfig:
    """分任务模型。留空回退到 llm.model。"""

    summary: str = ""
    collection_overview: str = ""
    translate: str = ""
    clip_analyze: str = ""
    copy: str = ""
    refine: str = ""
    vision: str = ""
    split: str = ""


@dataclass
class LlmProviderConfig:
    """一个服务商 = 一套 base_url + 一把 api_key + 它上面能用的模型名。"""

    id: str = ""
    name: str = ""
    protocol: str = "openai"
    base_url: str = ""
    api_key: str = ""
    models: list[str] = field(default_factory=list)
    profile: str = "cloud_standard"
    thinking_protocol: str = "auto"
    concurrency: int = 0
    optimize_batch_size: int = 0
    translate_batch_size: int = 0
    json_mode: bool = False
    local_gpu: bool | None = None


@dataclass
class LlmConfig:
    base_url: str = "https://api.deepseek.com/v1"
    api_key: str = ""
    model: str = "deepseek-chat"
    temperature: float = 0.3
    max_tokens: int = 32768
    max_input_chars: int = 24000
    chunk_size: int = 6000
    chunk_overlap: int = 400
    thinking: str = "auto"
    timeout_seconds: int = 300
    proxy: str = ""
    # 总结角色。standard 在 Workbench 里已经退役，默认必须给一个活着的角色。
    role: str = "wengao"
    # 附加提示词：把资源目录里那篇对抗性提示词再接进 system。默认关。
    extra_prompt: bool = False
    # 坏 JSON 抢救开关。默认关 = 严格档线上行为。
    rescue_json: bool = False
    # 总结输出语言。follow_ui = 跟界面语言，source = 跟素材语言，
    # zh-CN / en-US = 钉死。默认跟界面：英文界面的用户不该被喂中文总结。
    summary_language: str = "follow_ui"
    tasks: LlmTasksConfig = field(default_factory=LlmTasksConfig)
    # 有些网关会按客户端指纹/UA 拦人。留空用内置默认 UA。
    user_agent: str = ""
    # 额外请求头（如 opencode zen 的 x-opencode-session、Azure 的 api-version）。
    extra_headers: dict[str, str] = field(default_factory=dict)
    providers: list[LlmProviderConfig] = field(default_factory=list)
    # 当前生效的服务商 id。空 = 第一条。
    active_provider: str = ""


@dataclass
class PublishConfig:
    require_confirm: bool = True
    min_interval_seconds: int = 60
    max_comment_chars: int = 900
    disclose_ai: bool = True
    disclosure_text: str = "（本总结由 AI 依据视频字幕／弹幕生成）"
    # 摘要字段已下线；保留只为兼容老配置，不再参与计算。
    max_summary_chars: int = 400
    # 发布笔记时把摘要预览作为评论卡同步到视频评论区；默认开启。
    auto_comment: bool = True


@dataclass
class RetentionConfig:
    """保留天数。0 = 不自动清理。"""

    source_days: int = 30
    audio_days: int = 3
    frames_days: int = 7
    subtitle_days: int = 0
    export_days: int = 0


@dataclass
class StorageConfig:
    # 独立数据库与凭据：默认落在 Workbench 自己的家里。
    db_path: str = "~/.video-workbench/wb.db"
    key_path: str = "~/.video-workbench/key.bin"
    media_root: str = "%APPDATA%/VideoWorkbench/media"
    cache_root: str = "%APPDATA%/VideoWorkbench/cache"
    models_root: str = "%APPDATA%/VideoWorkbench/models"
    ffmpeg_dir: str = "%APPDATA%/VideoWorkbench/bin"
    # 空串表示沿用项目内 export/；非空表示全局默认字幕与烧录视频导出目录。
    export_dir: str = ""
    retention: RetentionConfig = field(default_factory=RetentionConfig)


@dataclass
class UiConfig:
    """界面偏好。只影响看起来是什么样，不参与 NEEDS_RESTART。"""

    # 四选一：studio / ark / exhibition / system，直接持久化。
    skin: str = "ark"
    rail_collapsed: bool = False
    # 首次启动向导看过没有。
    onboarded: bool = False


@dataclass
class DesktopPrefs:
    """桌面壳偏好。字段名与顺序严格照 desktop/shared/ipc-contract.ts。"""

    skin: str = "studio"
    mica_enabled: bool = True
    sound_mode: str = "all"
    keymap_preset: str = "premiere"
    custom_keymaps: dict[str, Any] = field(default_factory=dict)
    active_layout: str = "default"
    saved_layouts: list[dict[str, Any]] = field(default_factory=list)
    dev_tools_visible: bool = False
    language: str = "zh-CN"
    auto_check_updates: bool = True


DESKTOP_PREFS_FIELDS = tuple(f.name for f in dataclasses.fields(DesktopPrefs))
DESKTOP_SOUND_MODES = ("all", "background", "muted")
DESKTOP_KEYMAP_PRESETS = ("premiere", "resolve", "capcut")


@dataclass
class AppSectionConfig:
    language: str = "zh-CN"
    # auto | file | http：媒体给 WebView 的方式。
    media_server: str = "auto"
    # 新建任务页选中的处理模式 id（内置或自定义）。
    active_task_mode: str = "transcribe_summary"
    # 自定义处理模式：模块自由组合与排序。
    task_modes: list[dict[str, Any]] = field(default_factory=list)
    # 一次性把老配置中自定义模式的 merge.run 迁移到 auto。
    task_modes_merge_auto_migrated: bool = False


#: 画质规范值（对外的唯一集合）。旧配置里的 720p/1080p/4k/best/360P 在读入时
#: 通过 normalize_quality 收敛，校验不炸老文件；保存时写规范值。
QUALITY_VALUES = ("4K", "1080P+", "1080P", "720P", "480P")
_QUALITY_ALIASES = {
    "4k": "4K",
    "1080p+": "1080P+",
    "1080p": "1080P",
    "720p": "720P",
    "480p": "480P",
    "best": "1080P",
    "360p": "480P",
}


QUALITY_DOWNGRADE_POLICIES = ("block", "warn")
BILI_SUBTITLE_MODES = ("human_then_ai", "human_only", "off")


def normalize_quality_downgrade_policy(value: Any) -> str:
    text = str(value or "").strip().lower()
    return text if text in QUALITY_DOWNGRADE_POLICIES else "block"


def normalize_bili_subtitle_mode(value: Any) -> str:
    text = str(value or "").strip().lower()
    return text if text in BILI_SUBTITLE_MODES else "human_then_ai"


def normalize_quality(value: Any) -> str:
    """任意历史画质值 → 规范值。认不出返回默认 1080P，不抛。"""
    text = str(value or "").strip()
    if text in QUALITY_VALUES:
        return text
    return _QUALITY_ALIASES.get(text.lower(), "1080P")


@dataclass
class DownloadConfig:
    quality: str = "1080P"
    codec: str = "h264"
    # 非空时透传给所有 yt-dlp/YouTube 子进程 --proxy；留空继承环境变量。
    proxy: str = ""
    # YouTube 专用 Netscape cookies.txt。与 B 站 cookies_from / key.bin 完全隔离。
    youtube_cookies_file: str = ""
    concurrency: int = 2
    # 凭据来源：默认走 Workbench 自己的本地凭据，不再依赖 bili-scribe 登录态。
    cookies_from: str = "local"
    # 空段自动省略；单稿 page_title 为空。
    dir_template: str = "{up}/{collection}/{title}/{page_title}"
    # 下载后端：ytdlp 为主，bbdown 是手动兜底（不自动切换）。
    backend: str = "ytdlp"
    bbdown_path: str = ""
    bbdown_args: str = ""
    # 自定义 yt-dlp 可执行文件路径。留空 = 沿用内置/PATH/模块探测。
    # 填了就必须真存在，写错路径会抛 DEPENDENCY_MISSING 而不是静默回落。
    yt_dlp_path: str = ""
    # 画质降级策略：block=可避免降级时阻断（片源原生封顶放行）；warn=仅告警继续。
    quality_downgrade_policy: str = "block"
    # B 站平台字幕复用：human_then_ai=优先人工无人工用 AI；human_only=仅人工；off=不复用。
    bili_subtitle_mode: str = "human_then_ai"


@dataclass
class TranscribeConfig:
    engine: str = "whisper"
    model: str = "large-v3-turbo"
    device: str = "auto"
    #: **已失效但保留**：CrispASR 的量化在 GGUF 文件里，没有运行时精度这一档。
    #: 老配置文件里有这个键，删掉会让 ``_fill`` 把它当未知键记进 ``foreign_keys``。
    compute_type: str = "auto"
    language: str = "auto"
    vad: bool = True
    word_timestamps: bool = True
    # 模型下载源：mirror = 国内镜像（默认），official = 官方站。
    # 显式设置 HF_ENDPOINT 环境变量时那个值优先，见 infra/models._hf_endpoint。
    model_mirror: str = "mirror"
    # 热词：专有名词、人名、术语。**只影响识别，不改字幕文本**。
    # 归一化见 normalize_hotwords；各引擎能吃到多少由 infra/models 的
    # capabilities 声明（faster-whisper 是尽力而为，Qwen3 / Parakeet 是真生效）。
    hotwords: list[str] = field(default_factory=list)


@dataclass
class TranslateConfig:
    target: str = "auto"
    bilingual: bool = True
    # 双语版式（方案书 §5.11.2 的 layout 取值）。
    layout: str = "original_top"
    glossary: list[str] = field(default_factory=list)


# 翻译枚举定义在配置层，core/translator.py 反过来从这里取用。
TRANSLATE_TARGETS = ("auto", "zh", "en", "ja")
BILINGUAL_MODES = ("original_top", "translated_top", "original_only", "translated_only")

# 模型下载源。定义在配置层，infra/models.py 反过来从这里取用。
MODEL_MIRRORS = ("mirror", "official")

# 语音引擎。auto = 按语种与本地已下载的模型自动路由（决策档 D4）。
# 定义在配置层，与 infra/models 的 ENGINE_* 常量同名同值，但**不互相 import**：
# models 要读 spec、config 要校验 spec 名，双向依赖只会换来一个循环导入。
#
# Batch 3：``faster-whisper`` 换成 ``whisper``。**老配置不炸**——``_enum`` 之前先过
# ``_normalize_transcribe``，把旧值折成规范名再校验（见那里的说明）。
ASR_ENGINES = ("auto", "whisper", "parakeet", "qwen3-asr")

#: ``transcribe.device`` 的规范取值。
#:
#: ``cuda`` 已退役：显卡走底座自带的 Vulkan，引擎只需要知道「可以试加速」还是
#: 「只准用 CPU」。老配置里的 ``cuda`` 在读入时折成 ``auto``。
TRANSCRIBE_DEVICES = ("auto", "cpu")

#: ``transcribe.compute_type`` 的**历史**取值。
#:
#: 这个字段随 CTranslate2 一起失去作用——CrispASR 的量化在模型文件里（GGUF），
#: 没有「推理时算成什么精度」这一档。但字段**保留**：老配置文件里有它，删掉会让
#: 用户的既有文件在 ``_fill`` 里变成「未知键」。保留 + 不校验 = 静默兼容。
TRANSCRIBE_COMPUTE_TYPES = ("auto", "float16", "int8_float16", "int8", "float32")

# 热词上限。50 条 / 500 字符是**配置层**的上限（防止用户把一整篇文章贴进去），
# 单引擎真正能吃多少由 infra/models 的 capabilities.hotwords_max_items 决定，
# 引擎侧会再截一次。
HOTWORDS_MAX_ITEMS = 50
HOTWORDS_MAX_CHARS = 500

#: 热词分隔符。中文输入法下用户很可能打的是全角逗号/顿号/分号。
_HOTWORD_SPLIT = re.compile(r"[,，;；、\n\r\t]+")


def split_hotwords(value: Any) -> list[str]:
    """任意输入 → 干净的热词列表，**不截断**。供 _check_hotwords 数真实条数用。"""
    if value is None:
        return []
    if isinstance(value, str):
        raw: list[Any] = _HOTWORD_SPLIT.split(value)
    elif isinstance(value, (list, tuple, set)):
        raw = []
        for item in value:
            if isinstance(item, str):
                raw.extend(_HOTWORD_SPLIT.split(item))
            elif item is None:
                continue
            else:
                raw.append(str(item))
    else:
        raw = [str(value)]
    out: list[str] = []
    seen: set[str] = set()
    for item in raw:
        text = str(item).strip()
        if not text or text in seen:
            continue
        seen.add(text)
        out.append(text)
    return out


def normalize_hotwords(value: Any) -> list[str]:
    """任意历史/前端输入 → 干净的热词列表（已按上限截断）。**不抛异常**。

    接受 list、单个字符串（按逗号/分号/顿号/换行切）、None。
    去首尾空白、去空、去重（保序，因为引擎侧按顺序吃）、超上限截断。

    为什么不抛：热词是"锦上添花"的字段，用户从别处粘一段带空行的文本进来
    不该让整份配置校验失败——静默清洗比报错有用。真超限时由 validate 报
    （见 _check_hotwords，它数的是截断**之前**的条数）。
    """
    return split_hotwords(value)[:HOTWORDS_MAX_ITEMS]


@dataclass
class SubtitleConfig:
    default_style: str = "default"
    # v2：全局完整样式工作配置。空 dict = 沿用 default_style。
    default_style_config: dict[str, Any] = field(default_factory=dict)
    optimize: bool = True
    optimize_auto_apply: bool = False
    concurrency: int = 3
    auto_glossary: bool = True
    cache_enabled: bool = True
    cache_ttl_days: int = 7
    split_max_cjk: int = 22
    split_max_en: int = 16
    split_allow_no_words: bool = False
    translate: TranslateConfig = field(default_factory=TranslateConfig)


@dataclass
class ClipConfig:
    highlight_min_seconds: int = 15
    highlight_max_seconds: int = 90
    segment_min_seconds: int = 120
    # 放宽默认软上限至 30 分钟：分块分章模式不再硬截尾，仅做异常兜底。
    segment_max_seconds: int = 1800
    candidate_count: int = 12
    snap_tolerance_ms: int = 2000
    # --- B + C 新增（方案书 §2.2）---
    analyze_mode: str = "auto"  # "auto" | "single" | "chunked"
    chunk_minutes: int = 15  # 分块分章每块时长
    chunk_overlap_seconds: int = 90  # 相邻分块重叠区，防跨块观点被撕裂
    compact_level: str = "light"  # 去水默认档位："light" | "standard" | "aggressive"
    compact_min_keep_seconds: int = 15  # 防鬼畜护栏：最小保留子段时长
    compact_min_cut_gap_seconds: int = 4  # 防鬼畜护栏：切除空隙小于该值则合并
    compact_max_ranges: int = 10  # 单章最大拆分段数上限
    seam_crossfade_ms: int = 50  # 多段直出音频接缝微交叉淡化
    # --- v2 新增（决策 #4 / #5）---
    concurrency: int = 6  # 分章/去水/高光的 LLM 并发度，1–32
    chapter_granularity: str = "natural"  # 大章聚类粒度："compact" | "long" | "natural"
    # --- 既有导出/竖屏/音频字段不变 ---
    vertical_mode: str = "center"
    follow_enhance: bool = True
    bgm_volume: float = 0.25
    bgm_duck: bool = True
    fade_ms: int = 0
    # --- v3 新增：切片共享导出规格预设（Sublate Batch 3 · 1c）---
    # 只存用户自定义预设；内置 2 套在 core/clip_presets.py 里只读。
    export_presets: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class LegacyImportState:
    """从旧 ~/.bili-scribe 一次性只读导入的状态（第 13 段）。"""

    completed: bool = False
    imported_at: str = ""
    source_dir: str = ""


# ------------------------------------------------------------- 服务商解析


def provider_id(name: str, base_url: str) -> str:
    """给服务商生成一个可读且稳定的 id。"""
    url = (base_url or "").strip()
    host = ""
    if "://" in url:
        host = url.split("://", 1)[1].split("/", 1)[0].split(":", 1)[0]
    # 本机网关没有可读的商号，统一叫 local。
    if host.lower() in {"localhost", "127.0.0.1", "0.0.0.0"} or host.lower().endswith(".local"):
        return "local"
    generic = {"api", "www", "gateway", "prod", "v1", "open"}
    tails = {"com", "cn", "net", "org", "io", "ai", "dev", "co", "me", "cc", "xyz", "com.cn"}
    for label in (host or "").split("."):
        low = label.strip().lower()
        if not low or low in generic or low in tails:
            continue
        if (
            low.isascii()
            and any("a" <= ch <= "z" for ch in low)
            and low.replace("-", "").replace("_", "").isalnum()
        ):
            return low
        break
    seed = f"{(name or '').strip()}|{url}".encode("utf-8", "replace")
    return "p_" + hashlib.sha1(seed).hexdigest()[:8]


def parse_model_spec(spec: str) -> tuple[str, str]:
    """把 llm.tasks.* 的取值拆成 (服务商 id, 模型名)。"""
    text = (spec or "").strip()
    if not text:
        return "", ""
    if "/" in text:
        head, tail = text.split("/", 1)
        if head and tail:
            return head.strip(), tail.strip()
    return "", text


def find_provider(llm: Any, ref: str) -> Any | None:
    """按 id 或名称找服务商（大小写不敏感，名称允许中文）。"""
    key = (ref or "").strip().lower()
    if not key:
        return None
    for p in getattr(llm, "providers", None) or []:
        if (
            str(getattr(p, "id", "")).lower() == key
            or (getattr(p, "name", "") or "").strip().lower() == key
        ):
            return p
    return None


def resolve_task_model(llm: Any, task: str = "") -> tuple[Any, str]:
    """任务 -> (服务商, 模型名)。这是所有 LLM 调用取参数的唯一入口。"""
    providers = list(getattr(llm, "providers", None) or [])
    active_ref = str(getattr(llm, "active_provider", "") or "").strip().lower()
    active = next(
        (p for p in providers if str(getattr(p, "id", "")).strip().lower() == active_ref), None
    )
    if active is None and providers:
        active = providers[0]
    default_model = str(getattr(llm, "model", "") or "")
    if active is None:
        active = LlmProviderConfig(
            id="default",
            name="默认服务商",
            base_url=str(getattr(llm, "base_url", "") or ""),
            api_key=str(getattr(llm, "api_key", "") or ""),
            models=[default_model] if default_model else [],
        )
    tasks = getattr(llm, "tasks", None)
    spec = ""
    if task and tasks is not None:
        # split 没单独配时先退到 refine（同一类语感活），再退到默认模型。
        for name in (task, "refine") if task == "split" else (task,):
            spec = str(getattr(tasks, name, "") or "").strip()
            if spec:
                break
    pref, model = parse_model_spec(spec)
    if pref:
        hit = find_provider(llm, pref)
        if hit is not None:
            return hit, model or (hit.models[0] if hit.models else "")
        # 前缀对不上任何服务商：可能是手改打错，也可能是 OpenRouter / HF 风格的
        # 模型 id 自带斜杠。模型名还在别家列表里时按模型名找家，否则整串当模型名。
        home = next((p for p in providers if model and model in (p.models or [])), None)
        if home is not None:
            return home, model
        return active, spec
    if model:
        home = next((p for p in providers if model in (p.models or [])), None)
        return (home or active), model
    return active, (default_model or (active.models[0] if active.models else ""))


def _positive_int(value: Any) -> int:
    """把正整数解析出来；0、负数、bool 或非法值一律返回 0（表示按档位默认）。"""
    if isinstance(value, bool):
        return 0
    try:
        number = int(value)
    except (TypeError, ValueError):
        return 0
    return number if number > 0 else 0


def resolve_provider_execution(provider: Any, subtitle_cfg: Any = None) -> dict[str, Any]:
    """把一个服务商的执行档解析成具体参数。并发/批量默认值的唯一 owner。"""
    profile = str(getattr(provider, "profile", "") or "cloud_standard").strip().lower()
    if profile not in PROVIDER_PROFILES:
        profile = "cloud_standard"
    protocol = str(getattr(provider, "thinking_protocol", "") or "auto").strip().lower()
    if protocol not in THINKING_PROTOCOLS:
        protocol = "auto"
    local = profile == "local"

    raw_concurrency = _positive_int(getattr(provider, "concurrency", 0))
    if raw_concurrency > 0:
        concurrency = min(32, raw_concurrency)
    elif local:
        concurrency = 1
    elif profile == "cloud_high":
        concurrency = 12
    else:
        base = _positive_int(getattr(subtitle_cfg, "concurrency", 3)) or 3
        concurrency = min(32, base)

    raw_optimize = _positive_int(getattr(provider, "optimize_batch_size", 0))
    optimize = min(80, raw_optimize) if raw_optimize > 0 else (15 if local else 25)
    raw_translate = _positive_int(getattr(provider, "translate_batch_size", 0))
    translate = min(50, raw_translate) if raw_translate > 0 else (8 if local else 10)

    raw_gpu = getattr(provider, "local_gpu", None)
    return {
        "profile": profile,
        "thinking_protocol": protocol,
        "concurrency": concurrency,
        "optimize_batch_size": optimize,
        "translate_batch_size": translate,
        "json_mode": bool(getattr(provider, "json_mode", False)),
        "allow_empty_key": local,
        "local_gpu": local if raw_gpu is None else bool(raw_gpu),
    }


# =========================================================== 根对象


@dataclass
class WorkbenchConfig:
    """工作台的完整配置。"""

    app: AppSectionConfig = field(default_factory=AppSectionConfig)
    ui: UiConfig = field(default_factory=UiConfig)
    desktop: DesktopPrefs = field(default_factory=DesktopPrefs)
    server: ServerConfig = field(default_factory=ServerConfig)
    llm: LlmConfig = field(default_factory=LlmConfig)
    storage: StorageConfig = field(default_factory=StorageConfig)
    collect: CollectConfig = field(default_factory=CollectConfig)
    download: DownloadConfig = field(default_factory=DownloadConfig)
    transcribe: TranscribeConfig = field(default_factory=TranscribeConfig)
    subtitle: SubtitleConfig = field(default_factory=SubtitleConfig)
    clip: ClipConfig = field(default_factory=ClipConfig)
    publish: PublishConfig = field(default_factory=PublishConfig)
    legacy_import: LegacyImportState = field(default_factory=LegacyImportState)

    source_path: str | None = field(default=None, repr=False, compare=False)

    # 搬家标记：本次 load 是不是从旧家搬过来的，是就记来源绝对路径。
    migrated_from: ClassVar[str | None] = None

    # 本次 load 读到未知键时，把这些**键名**记在这里（只放键名不放值）。
    foreign_keys: ClassVar[list[str]] = []

    # ------------------------------------------------------- 服务商归一

    def override_llm(self, *, base_url: str = "", api_key: str = "", model: str = "") -> None:
        """把「当前服务商」指向给定端点（只改内存，不写盘）。"""
        llm = self.llm
        if base_url:
            llm.base_url = base_url
        if api_key:
            llm.api_key = api_key
        if model:
            llm.model = model
        card = find_provider(llm, llm.active_provider)
        if card is None:
            new_id = provider_id("accept", llm.base_url)
            llm.providers = list(llm.providers) + [
                LlmProviderConfig(
                    id=new_id,
                    name="验收端点",
                    protocol="openai",
                    base_url=llm.base_url,
                    api_key=llm.api_key,
                    models=[llm.model] if llm.model else [],
                )
            ]
            llm.active_provider = new_id
            return
        card.base_url = llm.base_url
        card.api_key = llm.api_key
        models = list(card.models or [])
        if llm.model and llm.model not in models:
            models.insert(0, llm.model)
        card.models = models

    def sync_providers(self) -> None:
        """把 llm.providers 与扁平的 base_url/api_key/model 对齐。

        providers 是真相；扁平字段是它的一面镜像。必须在 load() 与 apply() 里都跑，
        且跑在 validate() 之前。
        """
        llm = self.llm
        providers = [p for p in (llm.providers or []) if isinstance(p, LlmProviderConfig)]
        if not providers:
            providers = [
                LlmProviderConfig(
                    id=provider_id("默认服务商", llm.base_url),
                    name="默认服务商",
                    base_url=llm.base_url,
                    api_key=llm.api_key,
                    models=[llm.model] if llm.model else [],
                )
            ]
        else:
            # 补 id：手写的配置里通常没有 id，而界面要靠它定位卡片。
            seen: set[str] = set()
            for p in providers:
                if not p.id:
                    p.id = provider_id(p.name or "服务商", p.base_url)
                n = 1
                base = p.id
                while p.id in seen:
                    n += 1
                    p.id = f"{base}-{n}"
                seen.add(p.id)
        llm.providers = providers
        active = next((p for p in providers if p.id == llm.active_provider), None) or providers[0]
        llm.active_provider = active.id
        llm.base_url = active.base_url
        llm.api_key = active.api_key
        # 默认模型必须落在当前这家名下。
        if active.models and llm.model not in active.models:
            llm.model = active.models[0]

    # ------------------------------------------------------- 派生路径

    @staticmethod
    def _abs(raw: str) -> str:
        text = os.path.expandvars(str(raw))
        text = os.path.expanduser(text)
        return os.path.abspath(text)

    @property
    def db_path(self) -> str:
        return self._abs(self.storage.db_path)

    @property
    def key_path(self) -> str:
        return self._abs(self.storage.key_path)

    @property
    def media_root(self) -> str:
        return self._abs(self.storage.media_root)

    @property
    def cache_root(self) -> str:
        return self._abs(self.storage.cache_root)

    @property
    def models_root(self) -> str:
        return self._abs(self.storage.models_root)

    @property
    def ffmpeg_dir(self) -> str:
        return self._abs(self.storage.ffmpeg_dir)

    @property
    def export_dir(self) -> str:
        raw = str(getattr(self.storage, "export_dir", "") or "").strip()
        return self._abs(raw) if raw else ""

    @property
    def notes_dir(self) -> str:
        """预读笔记缓存目录：挂在数据库旁边，缓存可整个删掉而任务历史不行。"""
        return str(Path(self.db_path).parent / "notes-cache")

    # ------------------------------------------------------- 视图

    def public_view(self) -> dict[str, Any]:
        """暴露给主界面的子集，不含密钥。主界面每次加载都会打这个接口。"""
        data = dataclasses.asdict(self)
        data.pop("source_path", None)
        data["llm"].pop("api_key", None)
        # 服务商列表里的密钥同样要抹：``llm.api_key`` 抹了而 ``providers[].api_key``
        # 没抹，等于白抹——主界面谁都拿得到 JSON。这里只留尾 4 位，够界面显示
        # 「尾号 2E55」又不够拼出完整密钥。
        data["llm"]["providers"] = [
            {**p, "api_key": "", "key_tail": (p.get("api_key") or "")[-4:]}
            for p in data["llm"].get("providers", [])
        ]
        active, _model = resolve_task_model(self.llm)
        allow_empty = bool(resolve_provider_execution(active, self.subtitle)["allow_empty_key"])
        # 本机网关（profile=local）通常不设 key，此时"配没配"看的是 base_url+模型，
        # 而不是 api_key——否则界面永远显示"未配置"，用户会被逼去填一个假 key。
        has_model = bool((self.llm.model or "").strip()) or any(
            bool(str(m or "").strip()) for m in (active.models or [])
        )
        data["llm"]["configured"] = (
            bool((active.base_url or "").strip() and has_model)
            if allow_empty
            else bool(self.llm.api_key)
        )
        return data

    def settings_view(self) -> dict[str, Any]:
        """设置页面用的完整视图，含明文 api_key。调用点只有一个，别扩大。"""
        data = dataclasses.asdict(self)
        data.pop("source_path", None)
        return data

    def desktop_prefs_view(self) -> dict[str, Any]:
        """桌面壳偏好视图；字段顺序与 DesktopPrefs 契约一致。"""
        return dataclasses.asdict(self.desktop)

    def apply_desktop_prefs(self, patch: dict[str, Any]) -> dict[str, Any]:
        """局部更新 desktop 偏好，含类型/枚举校验；失败整体回滚。"""
        if not isinstance(patch, dict):
            raise WBError("VALIDATION", "desktop 偏好必须是映射结构", repr(patch))
        unknown = sorted(set(patch) - set(DESKTOP_PREFS_FIELDS))
        if unknown:
            raise WBError(
                "VALIDATION",
                f"desktop 存在未知配置项：{', '.join(unknown)}",
                f"可用键：{', '.join(DESKTOP_PREFS_FIELDS)}",
            )
        before_desktop = dataclasses.asdict(self.desktop)
        before_language = self.app.language
        try:
            merged = {**before_desktop, **patch}
            self.desktop = _fill(DesktopPrefs, merged, "desktop")
            if "language" in patch:
                # 桌面偏好是界面语言的入口；app 段跟着走，两个字段永远说同一句话。
                self.app.language = self.desktop.language
            validate(self)
        except Exception:
            self.desktop = _fill(DesktopPrefs, before_desktop, "desktop")
            self.app.language = before_language
            raise
        return self.desktop_prefs_view()

    # ------------------------------------------------------- 装载

    @classmethod
    def load(cls, path: str | os.PathLike | None = None) -> "WorkbenchConfig":
        """装载配置。

        - path 为 None：读 default_home()/workbench.json；不存在时依次探测
          ~/.video-workbench/config.yaml -> ~/.bili-scribe/config.yaml（含同目录
          workbench.json / workbench.llm.json sidecar），只读合并 + migrate_config，
          然后一次性原子落盘到 workbench.json。
        - 显式 .json：直接读写。
        - 显式 .yaml / .yml：仅作只读导入源，后续 save() 写同目录 workbench.json。
        """
        explicit = path is not None
        migrated_from: str | None = None
        raw: dict[str, Any] = {}
        side: dict[str, Any] = {}

        if explicit:
            given = Path(cls._abs(str(path)))
            if given.suffix.lower() == ".json":
                target = given
                if given.exists():
                    try:
                        loaded = json.loads(given.read_text(encoding="utf-8"))
                    except (OSError, ValueError) as exc:
                        raise WBError(
                            "VALIDATION",
                            "workbench.json 解析失败",
                            f"{given}: {exc}",
                        ) from exc
                    if not isinstance(loaded, dict):
                        raise WBError("VALIDATION", "workbench.json 顶层必须是映射结构", str(given))
                    raw = loaded
            else:
                if not given.exists():
                    raise FileNotFoundError(f"配置文件不存在：{given}")
                target = given.with_name(CONFIG_FILE_NAME)
                raw = _read_yaml(given)
                side = _legacy_sidecar(given)
        else:
            target = default_home() / CONFIG_FILE_NAME
            if target.exists():
                try:
                    loaded = json.loads(target.read_text(encoding="utf-8"))
                except (OSError, ValueError) as exc:
                    raise WBError(
                        "VALIDATION",
                        "workbench.json 解析失败",
                        f"{target}: {exc}",
                    ) from exc
                if not isinstance(loaded, dict):
                    raise WBError("VALIDATION", "workbench.json 顶层必须是映射结构", str(target))
                raw = loaded
            else:
                origin: Path | None = None
                for candidate in (
                    default_home() / LEGACY_CONFIG_NAME,
                    legacy_home() / LEGACY_CONFIG_NAME,
                ):
                    if (
                        candidate.exists()
                        or (candidate.parent / CONFIG_FILE_NAME).exists()
                        or (candidate.parent / LEGACY_LLM_EXT_NAME).exists()
                    ):
                        origin = candidate
                        break
                if origin is not None:
                    if origin.exists():
                        raw = _read_yaml(origin)
                    side = _legacy_sidecar(origin)
                    migrated_from = str(origin)

        # 旧扁平文件可能把 providers / active_provider / tasks 放在顶层；必须先
        # migrate_config 把它们并进 llm 段，再按段合并，否则 _merge_raw 会直接丢掉。
        migrated_raw = migrate_config(raw)
        migrated_side = migrate_config(side)
        merged = _merge_raw(migrated_raw, migrated_side)
        merged["schema_version"] = CONFIG_SCHEMA_VERSION
        merged = _with_clean_hotwords(merged, truncate=True)
        foreign: list[str] = sorted(
            set(foreign_keys(migrated_raw))
            | set(foreign_keys(migrated_side))
            | set(foreign_keys(merged))
        )
        cfg = cls(
            app=_fill(AppSectionConfig, merged.get("app"), "app", strict=False, unknown=foreign),
            ui=_fill(UiConfig, merged.get("ui"), "ui", strict=False, unknown=foreign),
            desktop=_fill(
                DesktopPrefs, merged.get("desktop"), "desktop", strict=False, unknown=foreign
            ),
            server=_fill(
                ServerConfig, merged.get("server"), "server", strict=False, unknown=foreign
            ),
            llm=_fill(LlmConfig, merged.get("llm"), "llm", strict=False, unknown=foreign),
            storage=_fill(
                StorageConfig, merged.get("storage"), "storage", strict=False, unknown=foreign
            ),
            collect=_fill(
                CollectConfig, merged.get("collect"), "collect", strict=False, unknown=foreign
            ),
            download=_fill(
                DownloadConfig, merged.get("download"), "download", strict=False, unknown=foreign
            ),
            transcribe=_fill(
                TranscribeConfig,
                merged.get("transcribe"),
                "transcribe",
                strict=False,
                unknown=foreign,
            ),
            subtitle=_fill(
                SubtitleConfig, merged.get("subtitle"), "subtitle", strict=False, unknown=foreign
            ),
            clip=_fill(ClipConfig, merged.get("clip"), "clip", strict=False, unknown=foreign),
            publish=_fill(
                PublishConfig, merged.get("publish"), "publish", strict=False, unknown=foreign
            ),
            legacy_import=_fill(
                LegacyImportState,
                merged.get("legacy_import"),
                "legacy_import",
                strict=False,
                unknown=foreign,
            ),
            source_path=str(target),
        )
        # 历史文件里语言字段可能只出现一边。判"显式写过"只能看 merged：
        # _fill 会给缺失键填默认 "zh-CN"，从 cfg 的值分不清"没写"与"写的就是 zh-CN"。
        app_section = merged.get("app")
        desktop_section = merged.get("desktop")
        app_has_language = isinstance(app_section, dict) and "language" in app_section
        desktop_has_language = isinstance(desktop_section, dict) and "language" in desktop_section
        if app_has_language and not desktop_has_language:
            cfg.desktop.language = cfg.app.language
        elif desktop_has_language and not app_has_language:
            cfg.app.language = cfg.desktop.language
        elif app_has_language and desktop_has_language and cfg.app.language != cfg.desktop.language:
            # 两边都写过且值不同：app.language 是老字段，以 app 为准。
            cfg.desktop.language = cfg.app.language
        # 纯净首次启动：目标 workbench.json 根本不存在，且没有从旧家搬来任何东西。
        # 四个条件缺一不可——判据必须是「盘上真的什么都没有」，而不是「读到的值等于默认」。
        # 只看 raw 是否为空不够：用户手写一份只含 schema_version 的文件也会读成空，
        # 那种情况绝不能把语言覆盖掉（那是已有配置，用户没说过要换语言）。
        if not target.exists() and migrated_from is None and not raw and not side:
            initial_lang = detect_os_language()
            cfg.app.language = initial_lang
            cfg.desktop.language = initial_lang
            if initial_lang == "en-US":
                # 英文界面的人第一眼多半在看英文视频：把英文字幕排到候选最前面，
                # 中文仍留在列表里（他可能就在看中文视频，只是界面用英文）。
                cfg.collect.prefer_subtitle_lang = list(DEFAULT_SUBTITLE_LANGS_EN)
        # 服务商先归一，再谈环境变量：反过来会被 sync_providers 吃回文件里的密钥。
        cfg.sync_providers()
        # **读旧配置当场归一。** ``load()`` 不调 ``validate()``（那是 save 与 RPC 入参
        # 的门），所以老用户升级后第一次启动，内存里留的是 ``engine="faster-whisper"``
        # / ``device="cuda"`` / ``model="large-v3"`` 三个已退役的值。它们会一路流到
        # ``transcribe_start``、设置页回显与下一次 ``save()``；下游每个消费点都得自己
        # 再折一次——那正是「一张表抄三遍，早晚有一份不一样」的开端。
        # 归一函数是幂等的：对已是规范名的配置再跑一遍不改任何值。
        _check_transcribe_compat(cfg.transcribe)
        cfg.download.quality_downgrade_policy = normalize_quality_downgrade_policy(
            cfg.download.quality_downgrade_policy
        )
        cfg.download.bili_subtitle_mode = normalize_bili_subtitle_mode(
            cfg.download.bili_subtitle_mode
        )
        # v3：自定义导出预设读旧配置当场归一（丢弃脏项，绝不阻断启动）。
        cfg.clip.export_presets = clip_presets_mod.validate_custom_presets(cfg.clip.export_presets)
        # 一次性内存迁移：把既有自定义处理模式里的 merge.run 迁成 auto。
        if not cfg.app.task_modes_merge_auto_migrated:
            for mode in cfg.app.task_modes or []:
                if not isinstance(mode, dict):
                    continue
                steps = mode.get("steps")
                if not isinstance(steps, list):
                    continue
                for step in steps:
                    if isinstance(step, dict) and step.get("module") == "merge.run":
                        params = step.get("params")
                        if not isinstance(params, dict):
                            params = {}
                            step["params"] = params
                        params["mode"] = "auto"
            cfg.app.task_modes_merge_auto_migrated = True
        # 隔离目录不变量：显式 --config 且没有显式 storage 键时，数据文件必须留在
        # 配置所在目录，绝不落到真实 ~/.video-workbench/。
        if explicit:
            storage_raw = merged.get("storage")
            storage_dict = storage_raw if isinstance(storage_raw, dict) else {}
            if "db_path" not in storage_dict:
                cfg.storage.db_path = str(target.parent / "wb.db")
            if "key_path" not in storage_dict:
                cfg.storage.key_path = str(target.parent / "key.bin")
            if "cache_root" not in storage_dict:
                cfg.storage.cache_root = str(target.parent / "cache")
        cfg.migrated_from = migrated_from
        if migrated_from is not None:
            # 旧 YAML 里的 storage 可能仍指着 ~/.bili-scribe（共用旧库/旧密钥）。
            # 搬家必须在 save() 之前重定到新家默认，否则新库会继续打开旧库。
            _reroot_legacy_storage(cfg.storage)
        cfg.foreign_keys = sorted(set(foreign))
        for key in cfg.foreign_keys:
            logger.warning("配置包含未知键，已忽略：%s", key)
        if migrated_from is not None:
            # 搬家落地：只写新家。旧家一个字节都不写，连 .bak 都不产生。
            try:
                cfg.save()
            except OSError:
                pass  # 新家暂时写不进去不影响本次启动，下次保存会补
        # 密钥允许被环境变量覆盖：先读新名，空则回落旧名。
        key = os.environ.get(ENV_API_KEY) or os.environ.get(LEGACY_ENV_API_KEY) or ""
        if key:
            cfg.llm.api_key = key
            active = find_provider(cfg.llm, cfg.llm.active_provider)
            if active is not None:
                active.api_key = key
        validate(cfg)
        return cfg

    # ------------------------------------------------------- 应用

    def apply(self, values: dict[str, Any]) -> list[str]:
        """把设置页提交的值原地写回。返回「需要重启才生效」的段落名。

        全有或全无：任一段校验失败就整体回滚。
        """
        snapshot = dataclasses.asdict(self)
        # 设置页可能把用户粘的整段热词文本原样提交上来，_fill 之前先洗。
        # **不截断**：截断会把下面 validate() -> _check_hotwords 的眼睛蒙上，
        # 第 51 条热词从此静默消失（见 _with_clean_hotwords 的 docstring）。
        values = _with_clean_hotwords(values, truncate=False)
        snapshot.pop("source_path", None)
        unknown_sections = sorted(set(values) - set(_SECTION_NAMES))
        if unknown_sections:
            raise WBError(
                "VALIDATION",
                f"存在未知配置段：{', '.join(unknown_sections)}",
                f"可用段：{', '.join(_SECTION_NAMES)}",
            )
        try:
            for name in _SECTION_NAMES:
                incoming = values.get(name)
                if not isinstance(incoming, dict):
                    continue
                current = getattr(self, name)
                merged = _deep_merge(snapshot.get(name) or {}, incoming)
                setattr(self, name, _fill(type(current), merged, name))
            # 设置页保存时归一旧画质写法（1080p/4k/best），磁盘上的历史值也
            # 不需要用户手动改。直接给 dataclass 字段赋值再 save 的低层调用保持原样，
            # 避免把 test_config_single_json 的 720p 透传语义变成另一条规则。
            if isinstance(values.get("download"), dict):
                self.download.quality = normalize_quality(self.download.quality)
            self.download.quality_downgrade_policy = normalize_quality_downgrade_policy(
                self.download.quality_downgrade_policy
            )
            self.download.bili_subtitle_mode = normalize_bili_subtitle_mode(
                self.download.bili_subtitle_mode
            )
            # 语言字段有两个入口（设置页走 app 段、桌面壳走 desktop 段）。
            # 顺序必须是：先校验显式值，再按"谁真的变了"决定同步方向；判不出来
            # 就抛错走外层 except 的整体回滚。
            app_in = values.get("app")
            desk_in = values.get("desktop")
            app_lang_given = isinstance(app_in, dict) and "language" in app_in
            desk_lang_given = isinstance(desk_in, dict) and "language" in desk_in
            if app_lang_given:
                _enum(self.app.language, APP_LANGUAGES, "app.language")
            if desk_lang_given:
                _enum(self.desktop.language, APP_LANGUAGES, "desktop.language")
            if app_lang_given and not desk_lang_given:
                self.desktop.language = self.app.language
            elif desk_lang_given and not app_lang_given:
                self.app.language = self.desktop.language
            elif app_lang_given and desk_lang_given and self.app.language != self.desktop.language:
                old_app = (snapshot.get("app") or {}).get("language")
                old_desk = (snapshot.get("desktop") or {}).get("language")
                app_changed = self.app.language != old_app
                desk_changed = self.desktop.language != old_desk
                if app_changed and not desk_changed:
                    self.desktop.language = self.app.language
                elif desk_changed and not app_changed:
                    self.app.language = self.desktop.language
                else:
                    raise WBError(
                        "VALIDATION",
                        "app.language 与 desktop.language 同时被改成不同值，无法判定以哪一侧为准",
                    )
            self.sync_providers()
            validate(self)
        except Exception:
            for name in _SECTION_NAMES:
                setattr(
                    self, name, _fill(type(getattr(self, name)), snapshot.get(name) or {}, name)
                )
            raise
        return [n for n in ("server",) if isinstance(values.get(n), dict)]

    # ------------------------------------------------------- 回写

    def save(self, path: str | os.PathLike | None = None) -> dict[str, Any]:
        """只原子写单个 workbench.json；绝不生成 / 更新 config.yaml 或 .bak。"""
        target_raw = path if path is not None else self.source_path
        if not target_raw:
            raise WBError("VALIDATION", "不知道要写到哪里：配置没有 source_path")
        target = Path(self._abs(str(target_raw)))
        if target.is_dir() or target.suffix.lower() in (".yaml", ".yml"):
            target = (
                target / CONFIG_FILE_NAME if target.is_dir() else target.with_name(CONFIG_FILE_NAME)
            )
        target.parent.mkdir(parents=True, exist_ok=True)
        # 写盘前归一一次：调用方可能只改了扁平字段（脚本、测试都这么干）。
        self.sync_providers()
        data = dataclasses.asdict(self)
        data.pop("source_path", None)
        payload = {"schema_version": CONFIG_SCHEMA_VERSION, **data}
        tmp = target.with_name(target.name + ".tmp")
        with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
        os.replace(tmp, target)
        self.source_path = str(target)
        return {
            "path": str(target),
            "ext": None,
            "backup": None,
            "bytes": target.stat().st_size,
            "schema_version": CONFIG_SCHEMA_VERSION,
        }


_SECTION_NAMES = (
    "app",
    "ui",
    "desktop",
    "server",
    "llm",
    "storage",
    "collect",
    "download",
    "transcribe",
    "subtitle",
    "clip",
    "publish",
    "legacy_import",
)


# =========================================================== 构造与校验


def _with_clean_hotwords(raw: dict[str, Any], *, truncate: bool) -> dict[str, Any]:
    """返回一份 transcribe.hotwords 已洗成列表的浅拷贝（不改入参）。

    **必须在 _fill 之前做**：_fill 的 list[...] 分支遇到字符串会直接抛「必须是列表」。
    热词是软字段——用户手写一份 hotwords: "张三,李四" 的 yaml 不该让程序起不来，
    所以这里先洗，洗成列表之后 _fill 那条分支就正常了。

    **``truncate`` 这两个入口必须分开，这是本条唯一要紧的地方：**

    * ``load()`` 走 ``truncate=True``（``normalize_hotwords``）：旧配置里热词多几条
      不该让程序起不来，静默截断到上限即可。
    * ``apply()`` 走 ``truncate=False``（``split_hotwords``）：**这里截断就等于把
      校验吃掉了**——apply 先洗再 ``validate()``，如果洗的时候就砍到 50 条，
      ``_check_hotwords`` 永远看不到第 51 条，用户新加的词被无声吞掉、界面却还显示
      着它。超限必须由 ``validate()`` 抛 ``VALIDATION``，让用户看见。

    为什么返回拷贝而不就地改：apply() 的入参是调用方（RPC 层）的 payload，
    就地改它会让「提交了什么」和「实际存了什么」在日志里对不上。
    """
    section = raw.get("transcribe")
    if not isinstance(section, dict) or "hotwords" not in section:
        return raw
    cleaned = (
        normalize_hotwords(section["hotwords"]) if truncate else split_hotwords(section["hotwords"])
    )
    out = dict(raw)
    out["transcribe"] = {**section, "hotwords": cleaned}
    return out


def _is_free_form_dict(hint: Any) -> bool:
    """dict[str, Any] 这种「值是任意结构」的映射：不做 str 拍平。"""
    args = get_args(hint) or ()
    return len(args) == 2 and args[1] is Any


def _fill(
    cls: type,
    values: Any,
    path: str = "",
    *,
    strict: bool = True,
    unknown: list[str] | None = None,
):
    """按 dataclass 结构递归构造。

    strict=True：未知键报 VALIDATION（apply / apply_desktop_prefs 用）。
    strict=False：未知键跳过并收进 unknown（load 用，绝不阻断启动）。
    """
    label = path or cls.__name__
    if values is None:
        return cls()
    if not isinstance(values, dict):
        raise WBError("VALIDATION", f"{label} 必须是映射结构", repr(values))

    known = {f.name for f in dataclass_fields(cls)}
    unknown_keys = set(values) - known
    if unknown_keys:
        if strict:
            raise WBError(
                "VALIDATION",
                f"{label} 存在未知配置项：{', '.join(sorted(unknown_keys))}",
                f"可用键：{', '.join(sorted(known))}",
            )
        if unknown is not None:
            for key in sorted(unknown_keys):
                unknown.append(f"{path}.{key}" if path else str(key))
    hints = get_type_hints(cls)
    kwargs: dict[str, Any] = {}
    for key, value in values.items():
        if key not in known:
            continue
        hint = hints.get(key)
        child = f"{path}.{key}" if path else key
        if isinstance(hint, type) and dataclasses.is_dataclass(hint):
            kwargs[key] = _fill(hint, value, child, strict=strict, unknown=unknown)
        elif hint is dict or str(hint).startswith("dict["):
            if value is None:
                kwargs[key] = {}
            elif isinstance(value, dict):
                if _is_free_form_dict(hint):
                    kwargs[key] = dict(value)
                else:
                    kwargs[key] = {str(k): str(v) for k, v in value.items()}
            else:
                raise WBError("VALIDATION", f"{child} 必须是映射结构", repr(value))
        elif hint is list or str(hint).startswith("list["):
            if value is None:
                kwargs[key] = []
            elif isinstance(value, (list, tuple)):
                elem = next(iter(get_args(hint) or ()), None)
                if isinstance(elem, type) and dataclasses.is_dataclass(elem):
                    kwargs[key] = [
                        _fill(elem, item, f"{child}[{i}]", strict=strict, unknown=unknown)
                        for i, item in enumerate(value)
                    ]
                else:
                    kwargs[key] = list(value)
            else:
                raise WBError("VALIDATION", f"{child} 必须是列表", repr(value))
        else:
            kwargs[key] = value
    return cls(**kwargs)


def _collect_unknown(spec: type, values: Any, prefix: str, out: list[str]) -> None:
    if not isinstance(values, dict):
        return
    hints = get_type_hints(spec)
    known = {f.name for f in dataclass_fields(spec)}
    for key, value in values.items():
        name = f"{prefix}.{key}" if prefix else str(key)
        if key not in known:
            out.append(name)
            continue
        hint = hints.get(key)
        if isinstance(hint, type) and dataclasses.is_dataclass(hint):
            _collect_unknown(hint, value, name, out)
        elif str(hint).startswith("list["):
            elem = next(iter(get_args(hint) or ()), None)
            if (
                isinstance(elem, type)
                and dataclasses.is_dataclass(elem)
                and isinstance(value, list)
            ):
                for index, item in enumerate(value):
                    _collect_unknown(elem, item, f"{name}[{index}]", out)


def foreign_keys(raw: Any) -> list[str]:
    """raw 里不属于配置模型的键名（点号路径）。只返回键名，绝不返回值。"""
    if not isinstance(raw, dict):
        return []
    out: list[str] = []
    filtered = {key: value for key, value in raw.items() if key != "schema_version"}
    _collect_unknown(WorkbenchConfig, filtered, "", out)
    return sorted(out)


# =========================================================== 旧 sidecar 读取


def _read_json(path: Path) -> dict[str, Any]:
    """坏 sidecar 当空处理：扩展配置丢了顶多退回默认，不该拦启动。"""
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _read_yaml(path: Path) -> dict[str, Any]:
    try:
        raw = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    except yaml.YAMLError as exc:
        raise WBError(
            "VALIDATION",
            "config.yaml 解析失败：检查缩进与冒号（YAML 不吃 Tab）",
            f"{path}: {exc}",
        ) from exc
    except OSError as exc:
        raise WBError("VALIDATION", "config.yaml 读取失败", f"{path}: {exc}") from exc
    if not isinstance(raw, dict):
        raise WBError("VALIDATION", "config.yaml 顶层必须是映射结构", str(path))
    return raw


def _legacy_sidecar(config_path: Path) -> dict[str, Any]:
    """读旧 YAML 同目录的 sidecar：workbench.json 全量优先，旧 llm sidecar 回落。"""
    data = _read_json(config_path.with_name(CONFIG_FILE_NAME))
    if data:
        return data
    legacy = _read_json(config_path.with_name(LEGACY_LLM_EXT_NAME))
    if legacy:
        keys = ("providers", "active_provider", "tasks")
        return {"llm": {key: legacy[key] for key in keys if legacy.get(key) is not None}}
    return {}


def migrate_config(raw: Any) -> dict[str, Any]:
    """把任意历史形状归一成 schema_version=1 的字典。幂等。"""
    data = copy.deepcopy(raw) if isinstance(raw, dict) else {}
    data.pop("schema_version", None)
    download = data.get("download")
    if isinstance(download, dict) and download.get("cookies_from") == "bili_scribe":
        # 旧版本把凭据来源写成 bili-scribe 引用；D2 后只读映射为本地凭据。
        download = dict(download)
        download["cookies_from"] = "local"
        data["download"] = download
    llm = data.get("llm")
    if not isinstance(llm, dict):
        llm = {}
    moved = False
    # 旧 workbench.llm.json 是扁平的 llm 三键，并进 llm 段。
    for key in ("providers", "active_provider", "tasks"):
        if key in data:
            value = data.pop(key)
            if key not in llm:
                llm[key] = value
            moved = True
    if moved or llm:
        data["llm"] = llm
    data["schema_version"] = CONFIG_SCHEMA_VERSION
    return data


def _merge_raw(raw: dict[str, Any], ext: dict[str, Any]) -> dict[str, Any]:
    """yaml 与 sidecar 合并成一份 dict：共享键以 yaml 为准，扩展键只有 sidecar 有。"""
    out: dict[str, Any] = {}
    for name in _SECTION_NAMES:
        side = ext.get(name)
        base = dict(side) if isinstance(side, dict) else {}
        top = raw.get(name)
        out[name] = _deep_merge(base, top) if isinstance(top, dict) else base
    return out


def _deep_merge(base: dict[str, Any], incoming: dict[str, Any]) -> dict[str, Any]:
    """递归合并两个映射：字典逐层合，列表整份换。"""
    out = dict(base)
    for key, value in incoming.items():
        if isinstance(value, dict) and isinstance(out.get(key), dict):
            out[key] = _deep_merge(out[key], value)
        else:
            out[key] = value
    return out


def _looks_like_endpoint(url: str) -> bool:
    """服务商地址的形状检查：协议 + 主机有就行，路径随便。"""
    text = (url or "").strip()
    if "://" not in text:
        return False
    scheme, rest = text.split("://", 1)
    return scheme.lower() in ("http", "https") and bool(rest.split("/", 1)[0].strip())


def _enum(actual: Any, allowed: tuple[str, ...], label: str) -> None:
    if actual not in allowed:
        raise WBError(
            "VALIDATION",
            f"{label} 只能是 {' / '.join(allowed)}，收到：{actual!r}",
        )


def _range(actual: int | float, low: float, high: float | None, label: str) -> None:
    if not isinstance(actual, (int, float)) or isinstance(actual, bool):
        raise WBError("VALIDATION", f"{label} 必须是数字，收到：{actual!r}")
    if actual < low or (high is not None and actual > high):
        bound = f"{low}–{high}" if high is not None else f"≥ {low}"
        raise WBError("VALIDATION", f"{label} 必须 {bound}，收到：{actual}")


def _int_range(actual: Any, low: int, high: int | None, label: str) -> None:
    if not isinstance(actual, int) or isinstance(actual, bool):
        raise WBError("VALIDATION", f"{label} 必须是整数，收到：{actual!r}")
    _range(actual, low, high, label)


#: 老 ``transcribe.engine`` 值 → 规范名。**读旧值不报错**是 D4.2 明写的兼容要求。
_TRANSCRIBE_ENGINE_ALIASES = {
    "faster-whisper": "whisper",
    "faster_whisper": "whisper",
    "fasterwhisper": "whisper",
    "ctranslate2": "whisper",
    "parakeet-tdt": "parakeet",
    "qwen3": "qwen3-asr",
}

#: 老 ``transcribe.device`` 值 → 规范名。``cuda`` 折成 ``auto``：
#: 旧语义「有 N 卡就用」与新语义「能加速就加速」是同一件事。
_TRANSCRIBE_DEVICE_ALIASES = {
    "cuda": "auto",
    "gpu": "auto",
    "": "auto",
}


def _check_transcribe_compat(section: Any) -> None:
    """把老配置里的 ``engine`` / ``device`` **原地折成规范名**。

    为什么在 validate 里改值、而不是只在校验时宽容：这三个字段会被写回配置文件、
    也会被 ``transcribe_start`` 读走。只「校验时放过」等于让旧值一路流到下游，
    于是每个消费点都得再折一次——那正是「一张表抄三遍，早晚有一份不一样」的开端。

    折完再走 ``_enum``，所以未知值仍然报错：兼容的是**已知的老值**，不是任意拼写。
    """
    engine = str(getattr(section, "engine", "") or "").strip().lower()
    section.engine = _TRANSCRIBE_ENGINE_ALIASES.get(engine, engine)
    device = str(getattr(section, "device", "") or "").strip().lower()
    section.device = _TRANSCRIBE_DEVICE_ALIASES.get(device, device)
    # 老别名模型名（``tiny`` / ``turbo`` / ``large-v3``）折成规范名。
    # 折不了就原样留着，让 ``_check_engine_model`` 的未知模型分支按原样跳过——
    # 未知模型名归下载/使用路径报，这里不抢它的错。
    model = str(getattr(section, "model", "") or "").strip()
    if model:
        try:
            from video_workbench.infra import models as models_mod

            section.model = models_mod.spec(model).name
        except WBError:
            pass


def _check_engine_model(engine: Any, model: Any) -> None:
    """引擎与模型必须自洽。``auto`` 与空串跳过（那时由模型自己决定引擎）。

    为什么在配置层拦：这个组合错了，症状出现在几分钟后的转录里——引擎拿着一个
    不属于自己的模型目录去 load，报的是「文件不存在」或更糟的底层崩溃。用户完全
    看不出"是我在设置里选错了搭配"。这里拦的代价是一次同步报错，收益是把
    一个几分钟后、在子进程里、带一堆底层栈的失败，变成当场看得懂的提示。

    延迟 import：``infra.models`` 是下层，config 在模块级 import 它会多一条
    启动期依赖；这里只在 validate 里用一次。
    """
    name = str(engine or "").strip().lower()
    if not name or name == "auto":
        return
    from video_workbench.infra import models as models_mod

    try:
        found = models_mod.spec(str(model or ""))
    except WBError:
        # 未知模型名由各自的下载/使用路径报，这里不抢它的错
        return
    if found.engine != name:
        raise WBError(
            "VALIDATION",
            f"transcribe.engine 与 transcribe.model 不匹配：{name} 跑不了 {found.name}",
            f"{found.name} 属于 {found.engine}；把 engine 改成 auto，或换一个该引擎的模型",
        )


def _check_hotwords(value: Any) -> None:
    """热词的**上限**校验。清洗在 normalize_hotwords，这里只拦"明显过量"。

    为什么两处都要：normalize 静默截断（用户粘一段带空行的文本不该报错），
    但配置层必须让"50 条以上"这件事可见——否则用户加的第 51 条会被无声吞掉，
    而界面上它明明还在列表里。先 normalize 再判，判的是"截断前的真实条数"。
    """
    if value is None:
        return
    if not isinstance(value, list):
        raise WBError("VALIDATION", f"transcribe.hotwords 必须是列表，收到：{value!r}")
    cleaned = split_hotwords(value)
    if len(cleaned) > HOTWORDS_MAX_ITEMS:
        raise WBError(
            "VALIDATION",
            f"transcribe.hotwords 最多 {HOTWORDS_MAX_ITEMS} 条，收到 {len(cleaned)} 条",
        )
    joined = ", ".join(cleaned)
    if len(joined) > HOTWORDS_MAX_CHARS:
        raise WBError(
            "VALIDATION",
            f"transcribe.hotwords 合计最多 {HOTWORDS_MAX_CHARS} 字符，收到 {len(joined)} 字符",
        )


def check_hotwords(value: Any) -> list[str]:
    """热词的公开入口：洗成列表（**不截断**）+ 上限校验，返回可直接用的列表。

    为什么要有这个函数而不是让调用方各写一遍：上限的判据只能有一份。RPC 侧
    （``transcribe.start``）如果自己写一遍"最多 50 条"，配置侧改上限时它不会跟，
    于是同一个用户在两处得到两个答案。这里把 ``_check_hotwords`` 的判据原样借出来。

    不截断是刻意的：截断会让调用方拿到一份"看起来合法"的短列表，用户第 51 条热词
    从此静默消失。超限必须抛 ``VALIDATION``。
    """
    cleaned = split_hotwords(value)
    _check_hotwords(cleaned)
    return cleaned


def validate(cfg: WorkbenchConfig) -> None:
    """集中校验：只挡"写错了但看起来正常"的那一类。"""
    _enum(cfg.app.media_server, ("auto", "file", "http"), "app.media_server")
    _enum(cfg.app.language, APP_LANGUAGES, "app.language")
    _enum(cfg.ui.skin, SKIN_KEYS, "ui.skin")
    _enum(cfg.desktop.skin, DESKTOP_SKINS, "desktop.skin")
    _enum(cfg.desktop.language, APP_LANGUAGES, "desktop.language")
    _enum(cfg.desktop.sound_mode, DESKTOP_SOUND_MODES, "desktop.sound_mode")
    _enum(cfg.desktop.keymap_preset, DESKTOP_KEYMAP_PRESETS, "desktop.keymap_preset")
    for flag in ("mica_enabled", "dev_tools_visible", "auto_check_updates"):
        if not isinstance(getattr(cfg.desktop, flag), bool):
            raise WBError("VALIDATION", f"desktop.{flag} 只能是 true/false")
    if not isinstance(cfg.desktop.active_layout, str):
        raise WBError("VALIDATION", "desktop.active_layout 必须是字符串")
    if not isinstance(cfg.desktop.custom_keymaps, dict):
        raise WBError("VALIDATION", "desktop.custom_keymaps 必须是映射结构")
    if not isinstance(cfg.desktop.saved_layouts, list) or not all(
        isinstance(item, dict) for item in cfg.desktop.saved_layouts
    ):
        raise WBError("VALIDATION", "desktop.saved_layouts 必须是对象数组")
    _enum(cfg.llm.thinking, THINKING_MODES, "llm.thinking")
    _enum(cfg.llm.summary_language, SUMMARY_LANGUAGES, "llm.summary_language")

    for head_name, head_val in (getattr(cfg.llm, "extra_headers", None) or {}).items():
        for what, text in (("头名", head_name), ("值", head_val)):
            if chr(10) in str(text) or chr(13) in str(text):
                raise WBError("VALIDATION", f"llm.extra_headers 的{what}不能含换行", str(text))

    for i, p in enumerate(cfg.llm.providers or []):
        label = f"llm.providers[{i}]"
        _enum(p.protocol, PROVIDER_PROTOCOLS, f"{label}.protocol")
        _enum(p.profile, PROVIDER_PROFILES, f"{label}.profile")
        _enum(p.thinking_protocol, THINKING_PROTOCOLS, f"{label}.thinking_protocol")
        _int_range(p.concurrency, 0, 32, f"{label}.concurrency")
        _int_range(p.optimize_batch_size, 0, 80, f"{label}.optimize_batch_size")
        _int_range(p.translate_batch_size, 0, 50, f"{label}.translate_batch_size")
        if not isinstance(p.json_mode, bool):
            raise WBError("VALIDATION", f"{label}.json_mode 只能是 true/false")
        if p.local_gpu is not None and not isinstance(p.local_gpu, bool):
            raise WBError("VALIDATION", f"{label}.local_gpu 只能是 true/false/null")
        if p.base_url and not _looks_like_endpoint(p.base_url):
            raise WBError(
                "VALIDATION",
                f"{label}.base_url 必须是 http(s) 地址（到 /v1 这一层，不含 /chat/completions）",
                f"收到：{p.base_url!r}",
            )
    if cfg.llm.active_provider and find_provider(cfg.llm, cfg.llm.active_provider) is None:
        raise WBError(
            "VALIDATION",
            "llm.active_provider 指向一个不存在的服务商",
            f"收到：{cfg.llm.active_provider!r}；可用 id："
            f"{', '.join(p.id for p in cfg.llm.providers or []) or '（空）'}",
        )

    if cfg.llm.proxy:
        scheme = cfg.llm.proxy.split("://", 1)[0].lower()
        if "://" not in cfg.llm.proxy or scheme not in PROXY_SCHEMES:
            raise WBError(
                "VALIDATION",
                f"llm.proxy 必须是带协议的完整地址（如 http://127.0.0.1:8080），"
                f"收到：{cfg.llm.proxy!r}",
            )

    _range(cfg.collect.frames.max_frames, 0, None, "collect.frames.max_frames")
    _range(cfg.collect.frames.quality, 1, 100, "collect.frames.quality")

    if (
        str(cfg.download.quality or "").strip().lower()
        not in {value.lower() for value in QUALITY_VALUES}
        and str(cfg.download.quality or "").strip().lower() not in _QUALITY_ALIASES
    ):
        raise WBError(
            "VALIDATION",
            f"download.quality 只能是 {' / '.join(QUALITY_VALUES)}（兼容旧值 4k/1080p/720p/480p/best/360P）",
            f"收到：{cfg.download.quality!r}",
        )
    if cfg.download.proxy:
        scheme = cfg.download.proxy.split("://", 1)[0].lower()
        if "://" not in cfg.download.proxy or scheme not in PROXY_SCHEMES:
            raise WBError(
                "VALIDATION",
                f"download.proxy 必须是带协议的完整地址（如 http://127.0.0.1:8080），"
                f"收到：{cfg.download.proxy!r}",
            )
    _enum(cfg.download.codec, ("h264", "hevc", "av1"), "download.codec")
    _range(cfg.download.concurrency, 1, 8, "download.concurrency")
    _enum(cfg.download.backend, ("ytdlp", "bbdown"), "download.backend")
    _enum(cfg.download.cookies_from, COOKIES_FROM_VALUES, "download.cookies_from")
    cfg.download.quality_downgrade_policy = normalize_quality_downgrade_policy(
        cfg.download.quality_downgrade_policy
    )
    cfg.download.bili_subtitle_mode = normalize_bili_subtitle_mode(cfg.download.bili_subtitle_mode)
    # 归一成字符串：设置页可能提交 null，dataclass 默认值是 ""。
    if cfg.download.yt_dlp_path is None:
        cfg.download.yt_dlp_path = ""
    elif not isinstance(cfg.download.yt_dlp_path, str):
        raise WBError(
            "VALIDATION",
            "download.yt_dlp_path 只能是字符串路径或留空",
            f"收到：{cfg.download.yt_dlp_path!r}",
        )
    else:
        cfg.download.yt_dlp_path = cfg.download.yt_dlp_path.strip()

    _int_range(cfg.subtitle.concurrency, 1, 32, "subtitle.concurrency")
    _int_range(cfg.subtitle.cache_ttl_days, 1, 90, "subtitle.cache_ttl_days")
    _int_range(cfg.subtitle.split_max_cjk, 8, 40, "subtitle.split_max_cjk")
    _int_range(cfg.subtitle.split_max_en, 5, 32, "subtitle.split_max_en")
    for flag in ("auto_glossary", "cache_enabled", "split_allow_no_words"):
        if not isinstance(getattr(cfg.subtitle, flag), bool):
            raise WBError("VALIDATION", f"subtitle.{flag} 只能是 true/false")
    _enum(cfg.subtitle.translate.target, TRANSLATE_TARGETS, "subtitle.translate.target")
    _enum(cfg.subtitle.translate.layout, BILINGUAL_MODES, "subtitle.translate.layout")

    _check_transcribe_compat(cfg.transcribe)
    _enum(cfg.transcribe.engine, ASR_ENGINES, "transcribe.engine")
    _check_engine_model(cfg.transcribe.engine, cfg.transcribe.model)
    _check_hotwords(cfg.transcribe.hotwords)
    _enum(cfg.transcribe.device, TRANSCRIBE_DEVICES, "transcribe.device")
    # ``compute_type`` **不校验**：它已失效，而老配置里的值域不受新代码约束。
    # 校验它只会让一个完全不影响的字段拦住用户保存设置。
    _enum(cfg.transcribe.model_mirror, MODEL_MIRRORS, "transcribe.model_mirror")

    _range(cfg.clip.highlight_min_seconds, 1, None, "clip.highlight_min_seconds")
    _range(cfg.clip.highlight_max_seconds, 1, None, "clip.highlight_max_seconds")
    if cfg.clip.highlight_min_seconds > cfg.clip.highlight_max_seconds:
        raise WBError(
            "VALIDATION",
            "clip.highlight_min_seconds 不能大于 clip.highlight_max_seconds",
            f"{cfg.clip.highlight_min_seconds} > {cfg.clip.highlight_max_seconds}",
        )
    _range(cfg.clip.segment_min_seconds, 1, None, "clip.segment_min_seconds")
    # 0 是合法值，语义是「不限时长」：大章由子小节时间包络硬算，不再硬截尾。
    _range(cfg.clip.segment_max_seconds, 0, None, "clip.segment_max_seconds")
    if cfg.clip.segment_max_seconds and cfg.clip.segment_min_seconds > cfg.clip.segment_max_seconds:
        raise WBError(
            "VALIDATION",
            "clip.segment_min_seconds 不能大于 clip.segment_max_seconds",
            f"{cfg.clip.segment_min_seconds} > {cfg.clip.segment_max_seconds}",
        )
    _range(cfg.clip.candidate_count, 1, 100, "clip.candidate_count")
    _range(cfg.clip.snap_tolerance_ms, 0, 10000, "clip.snap_tolerance_ms")
    # ---- B + C 新增字段校验（方案书 §2.2）----
    _enum(cfg.clip.analyze_mode, ("auto", "single", "chunked"), "clip.analyze_mode")
    _int_range(cfg.clip.chunk_minutes, 5, 60, "clip.chunk_minutes")
    _int_range(cfg.clip.chunk_overlap_seconds, 0, 600, "clip.chunk_overlap_seconds")
    if cfg.clip.chunk_overlap_seconds >= cfg.clip.chunk_minutes * 60:
        raise WBError(
            "VALIDATION",
            "clip.chunk_overlap_seconds 必须小于 clip.chunk_minutes × 60",
            f"{cfg.clip.chunk_overlap_seconds} >= {cfg.clip.chunk_minutes * 60}",
        )
    _enum(
        cfg.clip.compact_level,
        ("light", "standard", "aggressive"),
        "clip.compact_level",
    )
    _int_range(cfg.clip.compact_min_keep_seconds, 1, 300, "clip.compact_min_keep_seconds")
    _int_range(cfg.clip.compact_min_cut_gap_seconds, 0, 60, "clip.compact_min_cut_gap_seconds")
    _int_range(cfg.clip.compact_max_ranges, 1, 50, "clip.compact_max_ranges")
    _int_range(cfg.clip.seam_crossfade_ms, 0, 300, "clip.seam_crossfade_ms")
    _int_range(cfg.clip.concurrency, 1, 32, "clip.concurrency")
    _enum(
        cfg.clip.chapter_granularity,
        ("compact", "long", "natural"),
        "clip.chapter_granularity",
    )
    _enum(cfg.clip.vertical_mode, ("center", "blur", "follow"), "clip.vertical_mode")
    if not isinstance(cfg.clip.follow_enhance, bool):
        raise WBError("VALIDATION", "clip.follow_enhance 只能是 true/false")
    _range(cfg.clip.bgm_volume, 0.0, 1.0, "clip.bgm_volume")
    if not isinstance(cfg.clip.bgm_duck, bool):
        raise WBError("VALIDATION", "clip.bgm_duck 只能是 true/false")
    _range(cfg.clip.fade_ms, 0, 3000, "clip.fade_ms")
    # v3：自定义导出预设严格校验（id/名称唯一、内置只读、18 项字段合法）。
    clip_presets_mod.check_custom_presets(cfg.clip.export_presets)

    for name in ("source_days", "audio_days", "frames_days", "subtitle_days", "export_days"):
        _range(getattr(cfg.storage.retention, name), 0, None, f"storage.retention.{name}")

    raw_export_dir = str(getattr(cfg.storage, "export_dir", "") or "").strip()
    if raw_export_dir:
        expanded_export_dir = os.path.expanduser(os.path.expandvars(raw_export_dir))
        if (
            expanded_export_dir.startswith("\\\\?\\")
            or expanded_export_dir.startswith("\\\\.\\")
            or os.path.abspath(expanded_export_dir).startswith(("\\\\?\\", "\\\\.\\"))
        ):
            raise WBError("VALIDATION", "storage.export_dir 不能是设备路径", raw_export_dir)

    _range(cfg.publish.max_comment_chars, 1, 1000, "publish.max_comment_chars")
    _range(cfg.publish.max_summary_chars, 1, 2000, "publish.max_summary_chars")

    task_modes_mod.validate_config_modes(cfg.app.task_modes)


# =========================================================== 渲染


def render_config_text(cfg: WorkbenchConfig) -> str:
    """诊断包用的配置快照：YAML 文本，零 bili 依赖。"""
    data = dataclasses.asdict(cfg)
    data.pop("source_path", None)
    data.pop("foreign_keys", None)
    body = yaml.safe_dump(data, allow_unicode=True, sort_keys=False)
    return "# VideoWorkbench 配置快照\n" + body
