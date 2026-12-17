"""ASR 模型目录：CrispASR 单文件权重的静态规格与能力声明。

**这一版是一次「目录换血」，不是加两个模型。** 迁移前的 9 个条目里，Whisper 是
CTranslate2 的多文件快照、Parakeet / Qwen3 是 sherpa-onnx 的多文件组合、LID 是
encoder+decoder 两件套。CrispASR 把这三族统一成**一个 GGUF/GGML 单文件**，伴生
组件也各自单文件，所以：

* 每个条目只有一个 ``filename``，没有多文件清单、没有 glob；
* 判定「下完了」= 那一个文件在位且字节数不低于登记值（见 ``models._files_ok``）；
* 落盘根目录改成 ``<models_root>/crispasr/<name>/<filename>``，与旧目录**物理隔离**
  （旧目录的清理由 ``models.scan_legacy_models`` / ``clean_legacy_models`` 负责）。

**为什么 ``required_files`` 还留着。** 它是上一版的公开形状，``models._files_ok``、
``core/transcriber._aligner_version`` 与若干既有用例都按它取文件名。删掉会让这一批
的改动面从「换目录」扩散到「改五个调用点」，而那五个点各自有独立的行为锁。所以它
降级成**由 ``filename`` 派生的只读属性**：一处真源、零漂移，调用点一行不用动。

**改这里的后果比改 ``models.py`` 大。** ``SPECS`` 的 ``name`` 是用户配置里会出现的
字符串；``sha256`` 决定「算不算下载完」；``capabilities`` 直接驱动界面控件——
``supports_hotwords=False`` 的引擎不该露出热词输入框，``hotwords_max_items`` 决定
它的硬上限。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

# 引擎标识。与 ``config.ASR_ENGINES`` 同源，但**不 import config**：
# config 反过来要 import 本模块的 spec，双向依赖只会换来一个循环导入。
ENGINE_WHISPER = "whisper"
ENGINE_PARAKEET = "parakeet"
ENGINE_QWEN3 = "qwen3-asr"

#: 过渡期别名。配置里残留的 ``faster-whisper`` 一律读成 ``whisper``——
#: 「读旧值不报错」是 D4.2 明写的兼容要求，而**新写入只写规范名**。
ENGINE_FASTER_WHISPER = ENGINE_WHISPER

#: 旧引擎名 → 规范名。**只有这一份**：config 校验、路由、界面回显都经
#: :func:``normalize_engine_name``，谁也别再抄一张表。
_ENGINE_ALIASES = {
    "faster-whisper": ENGINE_WHISPER,
    "faster_whisper": ENGINE_WHISPER,
    "fasterwhisper": ENGINE_WHISPER,
    "ctranslate2": ENGINE_WHISPER,
    "parakeet-tdt": ENGINE_PARAKEET,
    "qwen3": ENGINE_QWEN3,
}

#: 旧版残留目录（``<models_root>/`` 下一层）。清理只认这几个名字，
#: **绝不递归扫、绝不碰 ``crispasr/`` 与 ``runtimes/``**——那两个是新版的落点。
LEGACY_MODEL_DIRS = ("faster-whisper", "parakeet", "qwen3-asr", "lid", "vad", "cuda")

MB = 1024 * 1024

#: 新版统一落盘子目录。与旧目录并列在 ``<models_root>/`` 下，互不可见。
MODEL_SUBDIR = "crispasr"


def normalize_engine_name(value: Any) -> str:
    """把任意写法的引擎名折成规范名。空串与 ``auto`` 原样返回（它们不是引擎）。

    未知名字**不抛**：校验归 ``config`` 的枚举闸，这里只负责「能折就折」。
    抛异常会让一个拼错的历史配置在状态页上变成一次崩溃，而不是一行提示。
    """
    key = str(value or "").strip().lower()
    if not key or key == "auto":
        return key
    return _ENGINE_ALIASES.get(key, key)


@dataclass(frozen=True)
class ModelFile:
    """一个必需文件（单文件模型的通用形状）。

    ``relpath`` 用 ``/`` 分隔、可带子目录；CrispASR 的单文件模型恒为文件名本身。
    ``min_bytes`` 只拦「明显没下完」，真正的完整性由 ``sha256`` 判——两道分开是
    为了不必为了报一个「没下完」去读 1.5 GB 算哈希。
    """

    relpath: str
    min_bytes: int = 1
    sha256: str = ""


def _pinned(relpath: str, size: int, sha256: str = "") -> ModelFile:
    """按实测字节数登记一个文件，留 5% 的镜像重打包余量。"""
    return ModelFile(relpath=relpath, min_bytes=max(1, int(size * 0.95)), sha256=sha256)


@dataclass(frozen=True)
class ModelSpec:
    """一个模型或伴生组件。

    ``filename`` / ``size_bytes`` / ``sha256`` 三个字段逐字对齐决策档 D2.1 的表格：
    那是**实查**读数，不是估算，改任何一个都必须重跑一次真下载校验。
    """

    name: str
    label: str
    repo: str
    filename: str
    size_bytes: int
    sha256: str
    note: str = ""
    engine: str = ENGINE_WHISPER
    #: 落盘子目录。默认 ``crispasr``——与旧目录物理隔离是这一版的核心不变量。
    subdir: str = MODEL_SUBDIR
    companions: tuple[str, ...] = ()
    capabilities: dict[str, Any] = field(default_factory=dict)
    license: str = ""
    mirrors: tuple[str, ...] = ()

    @property
    def approx_bytes(self) -> int:
        """旧字段名。体积只有一份真源，别名是为了不动既有调用点。"""
        return self.size_bytes

    @property
    def approx_label(self) -> str:
        return _label(self.size_bytes)

    @property
    def folder(self) -> str:
        return self.subdir or MODEL_SUBDIR

    @property
    def required_files(self) -> tuple[ModelFile, ...]:
        """由 ``filename`` 派生的单文件判定（见模块 docstring 最后一段）。"""
        return (_pinned(self.filename, self.size_bytes, self.sha256),)

    @property
    def required_any(self) -> tuple[str, ...]:
        """单文件模型没有「二者之一」的语义。保留空元组让旧判定代码不必分支。"""
        return ()

    @property
    def allow_patterns(self) -> tuple[str, ...]:
        """单文件下载器不用 glob。保留文件名同理。"""
        return (self.filename,)


def _label(size: int) -> str:
    if size >= 1024 * MB:
        return f"{size / (1024 * MB):.1f} GB"
    return f"{size / MB:.0f} MB"


#: 欧洲语种表。``core/asr_router.py`` 与 ``workers/asr_engines/lid.py`` 都经模块属性
#: 现取这一份——**不许在别处抄第二张语种表**（那是「单一 owner 退化成两份值恰好
#: 相等」的经典形状）。
_EUROPEAN = (
    "en",
    "bg",
    "hr",
    "cs",
    "da",
    "nl",
    "et",
    "fi",
    "fr",
    "de",
    "el",
    "hu",
    "it",
    "lv",
    "lt",
    "mt",
    "pl",
    "pt",
    "ro",
    "sk",
    "sl",
    "es",
    "sv",
    "ru",
    "uk",
)

#: Whisper 族能力。三族都改成 ``supports_gpu=True``（GGUF 走 Vulkan 后端）、
#: ``supports_compute_type=False``（量化精度由文件固定，界面上那个下拉是废控件）。
_WHISPER_CAPS: dict[str, Any] = {
    "supports_gpu": True,
    "supports_compute_type": False,
    "supports_vad": True,
    "supports_hotwords": True,
    # Whisper 的热词走 ``--prompt``：PoC 实测「几乎无效」（命中全 0），所以是
    # 尽力而为，超限也无所谓——它不是硬约束，不许拿它当准确率保证。
    "hotwords_best_effort": True,
    "hotwords_limit_kind": "best_effort",
    "hotwords_languages": [],
    "hotwords_max_items": 0,
    "hotwords_max_chars": 200,
    "supported_languages": ["*"],
    "native_word_timestamps": True,
    "requires_aligner": False,
}

_PARAKEET_CAPS: dict[str, Any] = {
    "supports_gpu": True,
    "supports_compute_type": False,
    "supports_vad": True,
    # **诚实标记 False**：实测 CrispASR 下 Parakeet 既不消费 ``--hotwords`` 也不
    # 消费 ``--context``。写 True 会让界面露出一个填了没用的输入框——空壳控件
    # 比没有控件更糟。
    "supports_hotwords": False,
    "hotwords_best_effort": False,
    "hotwords_limit_kind": "",
    "hotwords_languages": [],
    "hotwords_max_items": 0,
    "hotwords_max_chars": 0,
    "supported_languages": list(_EUROPEAN),
    "native_word_timestamps": True,
    "requires_aligner": False,
}

_QWEN3_CAPS: dict[str, Any] = {
    "supports_gpu": True,
    "supports_compute_type": False,
    "supports_vad": True,
    "supports_hotwords": True,
    "hotwords_best_effort": False,
    # Qwen3 的热词走 ``--context``，会挤占 ``max_total_len``：超限直接截断音频，
    # 所以是硬上限，必须真截（实测 80 词 / 519 字时尾段 56 字全部丢词级对齐）。
    "hotwords_limit_kind": "hard_cut",
    "hotwords_languages": ["zh", "yue", "en"],
    "hotwords_max_items": 20,
    "hotwords_max_chars": 100,
    "supported_languages": ["zh", "yue", "en"],
    # Qwen3 自己不出时间戳，词级时间轴全靠伴生 ForcedAligner。
    "native_word_timestamps": False,
    "requires_aligner": True,
}

#: 5 个主模型（决策档 D2.1 上半张表，逐字对齐仓库名 / 文件名 / 字节数 / SHA256 / 许可）。
SPECS: tuple[ModelSpec, ...] = (
    ModelSpec(
        "qwen3-asr-1.7b",
        "Qwen3-ASR 1.7B · 中文最准",
        "cstr/qwen3-asr-1.7b-GGUF",
        "qwen3-asr-1.7b-q4_k.gguf",
        1607208832,
        "c63ddb13133829495c8317f5135b2b3a81dd5e4c5f9e3691f5e18c1b87ed8626",
        "中文 / 粤语 / 中英混杂；需伴生 ForcedAligner 与 Silero VAD",
        engine=ENGINE_QWEN3,
        companions=("qwen3-forced-aligner-0.6b", "silero-vad"),
        capabilities=_QWEN3_CAPS,
        license="Apache-2.0",
    ),
    ModelSpec(
        "qwen3-asr-0.6b",
        "Qwen3-ASR 0.6B · 中文，快一档",
        "cstr/qwen3-asr-0.6b-GGUF",
        "qwen3-asr-0.6b-q4_k.gguf",
        669367968,
        "968e5695eaa8a6cafa2da1e080869072fdba8f3509c4b8dc1f489d519629bc91",
        "体积不到 1.7B 的一半，准确率略低；与 1.7B 共用同一份 Aligner",
        engine=ENGINE_QWEN3,
        companions=("qwen3-forced-aligner-0.6b", "silero-vad"),
        capabilities=_QWEN3_CAPS,
        license="Apache-2.0",
    ),
    ModelSpec(
        "parakeet-tdt-0.6b-v3",
        "Parakeet-TDT 0.6B v3 · 英文与欧洲语言",
        "cstr/parakeet-tdt-0.6b-v3-GGUF",
        "parakeet-tdt-0.6b-v3-q4_k.gguf",
        417894912,
        "addef407ab841eef45739e78920fd8c00e63f78eaa823c490e600e0ab58080a1",
        "25 种欧洲语言，速度快；中文不支持，也不支持热词",
        engine=ENGINE_PARAKEET,
        companions=("silero-vad",),
        capabilities=_PARAKEET_CAPS,
        license="CC-BY-4.0",
    ),
    ModelSpec(
        "large-v3-turbo",
        "large-v3-turbo · 默认，全语种",
        "ggerganov/whisper.cpp",
        "ggml-large-v3-turbo-q5_0.bin",
        574041195,
        "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
        "准确率接近 large-v3，速度快数倍",
        engine=ENGINE_WHISPER,
        companions=("silero-vad",),
        capabilities=_WHISPER_CAPS,
        license="MIT",
    ),
    ModelSpec(
        "base",
        "base · 最快，用来试跑",
        "ggerganov/whisper.cpp",
        "ggml-base.bin",
        147951465,
        "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe",
        "只适合试跑；同时兼作语种识别的底座",
        engine=ENGINE_WHISPER,
        companions=("silero-vad",),
        capabilities=_WHISPER_CAPS,
        license="MIT",
    ),
)

#: 伴生组件：不在设置页单独出一行，但**参与**下载、校验、体积与引用计数。
COMPONENT_SPECS: tuple[ModelSpec, ...] = (
    ModelSpec(
        "qwen3-forced-aligner-0.6b",
        "Qwen3-ForcedAligner 0.6B · 词级时间戳",
        "cstr/qwen3-forced-aligner-0.6b-GGUF",
        "qwen3-forced-aligner-0.6b-q8_0.gguf",
        985594624,
        "539df5dd0fe1721e378ac13bfac9a26b1260dafb62d892c518c1f21244762636",
        "Qwen3 的词级时间轴全靠它；1.7B 与 0.6B 共用同一份",
        engine=ENGINE_QWEN3,
        license="Apache-2.0",
    ),
    ModelSpec(
        "silero-vad",
        "Silero VAD · 静音切分",
        "ggml-org/whisper-vad",
        "ggml-silero-v5.1.2.bin",
        885098,
        "29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf",
        "五个主模型共用；实测把纯音乐素材的复读 100% 消掉",
        engine="vad",
        license="MIT",
    ),
    ModelSpec(
        "lid-whisper-tiny",
        "Whisper-tiny LID · 语种识别",
        "ggerganov/whisper.cpp",
        "ggml-tiny.bin",
        77691713,
        "be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21",
        "只在本地没有 Whisper base 时才下载；有 base 就直接复用它",
        engine="lid",
        license="MIT",
    ),
)

DEFAULT_MODEL = "large-v3-turbo"

_BY_NAME = {spec_.name: spec_ for spec_ in (*SPECS, *COMPONENT_SPECS)}

#: 老模型名平滑映射（D2.1）。用户配置里残留的旧值读进来要能跑，不许报错。
_ALIASES = {
    # 旧 Whisper 六档 → 新的两档。tiny 归 base（同量级、base 更准），
    # 其余四档全部归 large-v3-turbo（新的主力腿）。
    "tiny": "base",
    "small": "large-v3-turbo",
    "medium": "large-v3-turbo",
    "large-v3": "large-v3-turbo",
    "large": "large-v3-turbo",
    "large-v2": "large-v3-turbo",
    "turbo": "large-v3-turbo",
    "large-v3-turbo-ct2": "large-v3-turbo",
    "large-v3-turbo-q5_0": "large-v3-turbo",
    # 引擎名 / 组件名直接当模型名的简写
    "parakeet": "parakeet-tdt-0.6b-v3",
    "parakeet-v3": "parakeet-tdt-0.6b-v3",
    "parakeet-tdt": "parakeet-tdt-0.6b-v3",
    "qwen3": "qwen3-asr-1.7b",
    "qwen3-asr": "qwen3-asr-1.7b",
    "qwen3-1.7b": "qwen3-asr-1.7b",
    "qwen3-0.6b": "qwen3-asr-0.6b",
    "aligner": "qwen3-forced-aligner-0.6b",
    "forced-aligner": "qwen3-forced-aligner-0.6b",
    "lid": "lid-whisper-tiny",
    "vad": "silero-vad",
}

#: 上一版遗留的判定常量。单文件模型用不到它们，但 ``models.py`` 仍在再导出，
#: 且 ``tests/wb/test_asr_phase1_foundation.py`` 直接引用。Batch 3 退役旧引擎时
#: 一起删——现在删会让那一批的改动面混进这一批。
REQUIRED_ALWAYS = ("config.json", "model.bin")
REQUIRED_ANY = ("tokenizer.json", "vocabulary.json")

__all__ = [
    "COMPONENT_SPECS",
    "DEFAULT_MODEL",
    "ENGINE_FASTER_WHISPER",
    "ENGINE_PARAKEET",
    "ENGINE_QWEN3",
    "ENGINE_WHISPER",
    "LEGACY_MODEL_DIRS",
    "MB",
    "MODEL_SUBDIR",
    "ModelFile",
    "ModelSpec",
    "REQUIRED_ALWAYS",
    "REQUIRED_ANY",
    "SPECS",
    "normalize_engine_name",
]
