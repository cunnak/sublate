"""ASR 模型目录：静态规格、能力声明与伴生组件表（Phase 1 从 ``models.py`` 抽出）。

**为什么单独一个模块。** 这份文件里全是常量与 dataclass：9 个可选模型、3 个隐藏
伴生组件、每个 spec 的必需文件 / SHA256 / 能力声明。它们不依赖运行期状态，也不调用
任何东西——把它们和下载 / 校验 / 卸载那套逻辑混在一个模块里，只会让「我要加一个模型」
变成「我要在一个一千行的文件里找插入点」。

**边界。** 这里只有数据：没有 ``WBError``、没有文件系统探测、没有 huggingface_hub。
所有会失败的动作（``spec()`` 查不到、``_files_ok()`` 判不完整、下载与卸载）都留在
``models.py``，它把这里的名字原样再导出，既有调用点（``models.SPECS``、
``models.ModelSpec``、``models._BY_NAME``）一个都不用改。

**改这里的后果比改 ``models.py`` 大。** ``SPECS`` 的 ``name`` 是用户配置里会出现的
字符串；``required_files`` 的 ``min_bytes`` 与 ``sha256`` 决定「算不算下载完」；
``capabilities`` 直接驱动 Phase 4 的界面控件——``supports_gpu=False`` 的引擎不该露出
GPU 开关，``hotwords_max_items`` 决定热词输入框的硬上限。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

# 引擎标识。与 ``config.ASR_ENGINES`` 同源，但**不 import config**：
# config 反过来要 import 本模块的 spec，双向依赖只会换来一个循环导入。
ENGINE_FASTER_WHISPER = "faster-whisper"
ENGINE_PARAKEET = "parakeet"
ENGINE_QWEN3 = "qwen3-asr"

# 旧实现的判定常量，保留给"下载不完整"那条错误文案与外部引用。
REQUIRED_ALWAYS = ("config.json", "model.bin")
REQUIRED_ANY = ("tokenizer.json", "vocabulary.json")

MB = 1024 * 1024


@dataclass(frozen=True)
class ModelFile:
    """一个必需文件。

    ``relpath`` 用 ``/`` 分隔、可带子目录（Qwen3 的 tokenizer 就在子目录里）。
    ``min_bytes`` 只拦"明显没下完"——镜像重打包会改几字节，真正的完整性由
    ``sha256`` 判；两道分开是为了不必为了报一个"没下完"去读 600MB 算哈希。
    """

    relpath: str
    min_bytes: int = 1
    sha256: str = ""


def _pinned(relpath: str, size: int, sha256: str = "") -> ModelFile:
    """按实测字节数登记一个文件，留 5% 的镜像重打包余量。"""
    return ModelFile(relpath=relpath, min_bytes=max(1, int(size * 0.95)), sha256=sha256)


@dataclass(frozen=True)
class ModelSpec:
    name: str
    label: str
    repo: str
    approx_bytes: int
    note: str = ""
    engine: str = ENGINE_FASTER_WHISPER
    #: 落盘子目录。空 = 用 ``engine``。lid / vad 这类没有独立引擎的组件自己填。
    subdir: str = ""
    required_files: tuple[ModelFile, ...] = ()
    required_any: tuple[str, ...] = ()
    allow_patterns: tuple[str, ...] = ()
    companions: tuple[str, ...] = ()
    capabilities: dict[str, Any] = field(default_factory=dict)
    license: str = ""
    mirrors: tuple[str, ...] = ()

    @property
    def approx_label(self) -> str:
        if self.approx_bytes >= 1024 * MB:
            return f"{self.approx_bytes / (1024 * MB):.1f} GB"
        return f"{self.approx_bytes / MB:.0f} MB"

    @property
    def folder(self) -> str:
        return self.subdir or self.engine


def _label(size: int) -> str:
    if size >= 1024 * MB:
        return f"{size / (1024 * MB):.1f} GB"
    return f"{size / MB:.0f} MB"


# Whisper 的判定规则原样保留：config.json 必须有，model.bin 小于 20MB 一律当作
# 下坏了的残留（最小的 tiny 也有 75MB），tokenizer/vocabulary 至少有一个。
_WHISPER_FILES = (
    ModelFile("config.json", 0),
    ModelFile("model.bin", 20 * MB),
)
_WHISPER_ANY = ("tokenizer.json", "vocabulary.json")
_WHISPER_ALLOW = (
    "config.json",
    "model.bin",
    "tokenizer.json",
    "vocabulary.*",
    "preprocessor_config.json",
)
_WHISPER_CAPS: dict[str, Any] = {
    "supports_compute_type": True,
    # initial_prompt 这条路 PoC 实测「几乎无效」（命中全 0，chars 9027→9017），
    # 所以 supports_hotwords 是 True、best_effort 也是 True——两件事都得说清楚。
    "supports_hotwords": True,
    "hotwords_best_effort": True,
    # 三个引擎的「超限了会怎样」必须能被界面区分开，否则只能写一句
    # "热词效果因引擎而异" 这种废话。三档取值：
    #   best_effort —— 本来就没多大用（Whisper 的 initial_prompt），超限也无所谓；
    #   slow_down   —— 条目越多每片解码越慢，但不会丢、不会报错（Parakeet）；
    #   hard_cut    —— 超限会挤占 max_total_len 直接截断音频，必须硬拦（Qwen3）。
    "hotwords_limit_kind": "best_effort",
    "hotwords_languages": [],
    "hotwords_max_items": 0,
    "hotwords_max_chars": 200,
    "supports_vad": True,
    "supports_gpu": True,
    "supported_languages": ["*"],
    "native_word_timestamps": True,
    "requires_aligner": False,
}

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

_PARAKEET_CAPS: dict[str, Any] = {
    "supports_compute_type": False,
    "supports_hotwords": True,
    "hotwords_best_effort": False,
    # 超限不会报错、也不会被静默丢弃：beam search 的路径数上限在那里，
    # 条目越多每片解码越慢（实测 24 条仍稳）。所以是「变慢」，不是「被砍」。
    "hotwords_limit_kind": "slow_down",
    "hotwords_languages": list(_EUROPEAN),
    "hotwords_max_items": 24,
    "hotwords_max_chars": 200,
    "supports_vad": True,
    # 纯 CPU：sherpa-onnx 这条腿用的是现网 CPU onnxruntime，D2.1 / D7.1 明确
    # 零 CUDA 运行时、零显存占用。写 True 会让 Phase 4 的界面露出一个点了没用的
    # GPU 开关——空壳控件比没有控件更糟。
    "supports_gpu": False,
    "supported_languages": list(_EUROPEAN),
    "native_word_timestamps": True,
    "requires_aligner": False,
}

_QWEN3_CAPS: dict[str, Any] = {
    "supports_compute_type": False,
    "supports_hotwords": True,
    "hotwords_best_effort": False,
    # Qwen3 的热词挤占 max_total_len：超限会直接把音频截断，所以是硬上限。
    "hotwords_limit_kind": "hard_cut",
    # 只声明实测过的语种；D4 的路由表把日韩与东南亚留给 Whisper。
    "hotwords_languages": ["zh", "yue", "en"],
    # D7.2 的安全上限：≤ 20 词 / ≤ 100 字。实测 119 词（1557 字）会挤占
    # max_total_len 导致音频被截断、RTF 从 0.04 飙到 0.372。
    "hotwords_max_items": 20,
    "hotwords_max_chars": 100,
    "supports_vad": True,
    # 纯 CPU，理由同 Parakeet：现网 onnxruntime 是 CPU 版，零 CUDA 运行时。
    "supports_gpu": False,
    "supported_languages": ["zh", "yue", "en"],
    # Qwen3 自己不出时间戳，词级时间轴全靠伴生 ForcedAligner。
    "native_word_timestamps": False,
    "requires_aligner": True,
}

_TOKENIZER_FILES = (
    _pinned(
        "tokenizer/merges.txt",
        1671853,
        "8831e4f1a044471340f7c0a83d7bd71306a5b867e95fd870f74d0c5308a904d5",
    ),
    _pinned(
        "tokenizer/vocab.json",
        2776833,
        "ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910",
    ),
    _pinned(
        "tokenizer/tokenizer_config.json",
        12487,
        "4942d005604266809309cabc9f4e9cb89ce855d59b14681fdc0e1cc62ea26c4c",
    ),
)
_TOKENIZER_ALLOW = ("tokenizer/*",)

# 仓库 id 与体积按 CTranslate2 的 int8/fp16 转换版量级估的；体积只用于设置页
# 提前告诉用户"要下多大"，不参与任何判定。
SPECS: tuple[ModelSpec, ...] = (
    ModelSpec(
        "tiny",
        "tiny · 最快，准确率低",
        "Systran/faster-whisper-tiny",
        75 * MB,
        "只适合试跑",
        required_files=_WHISPER_FILES,
        required_any=_WHISPER_ANY,
        allow_patterns=_WHISPER_ALLOW,
        capabilities=_WHISPER_CAPS,
        license="MIT",
    ),
    ModelSpec(
        "base",
        "base · 快",
        "Systran/faster-whisper-base",
        145 * MB,
        "",
        required_files=_WHISPER_FILES,
        required_any=_WHISPER_ANY,
        allow_patterns=_WHISPER_ALLOW,
        capabilities=_WHISPER_CAPS,
        license="MIT",
    ),
    ModelSpec(
        "small",
        "small · 均衡",
        "Systran/faster-whisper-small",
        484 * MB,
        "",
        required_files=_WHISPER_FILES,
        required_any=_WHISPER_ANY,
        allow_patterns=_WHISPER_ALLOW,
        capabilities=_WHISPER_CAPS,
        license="MIT",
    ),
    ModelSpec(
        "medium",
        "medium · 较准，较慢",
        "Systran/faster-whisper-medium",
        1500 * MB,
        "",
        required_files=_WHISPER_FILES,
        required_any=_WHISPER_ANY,
        allow_patterns=_WHISPER_ALLOW,
        capabilities=_WHISPER_CAPS,
        license="MIT",
    ),
    ModelSpec(
        "large-v3",
        "large-v3 · 最准",
        "Systran/faster-whisper-large-v3",
        3100 * MB,
        "CPU 上很慢",
        required_files=_WHISPER_FILES,
        required_any=_WHISPER_ANY,
        allow_patterns=_WHISPER_ALLOW,
        capabilities=_WHISPER_CAPS,
        license="MIT",
    ),
    ModelSpec(
        "large-v3-turbo",
        "large-v3-turbo · 默认",
        "mobiuslabsgmbh/faster-whisper-large-v3-turbo",
        1600 * MB,
        "准确率接近 large-v3，速度快数倍",
        required_files=_WHISPER_FILES,
        required_any=_WHISPER_ANY,
        allow_patterns=_WHISPER_ALLOW,
        capabilities=_WHISPER_CAPS,
        license="MIT",
    ),
    ModelSpec(
        "parakeet-tdt-0.6b-v3",
        "Parakeet-TDT 0.6B v3 · 英文与欧洲语言",
        "csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8",
        671724799,
        "25 种欧洲语言，纯 CPU 也很快；中文不支持",
        engine=ENGINE_PARAKEET,
        required_files=(
            _pinned(
                "encoder.int8.onnx",
                653312901,
                "269c3819b33395c9a85b68afa6378d76cb52ccb2f38cb9e657285c23e0a1ebe8",
            ),
            _pinned(
                "decoder.int8.onnx",
                11845274,
                "0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5",
            ),
            _pinned(
                "joiner.int8.onnx",
                6355277,
                "cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98",
            ),
            _pinned(
                "tokens.txt",
                93939,
                "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d",
            ),
            ModelFile("bpe.vocab", 64 * 1024),
        ),
        allow_patterns=(
            "encoder.int8.onnx",
            "decoder.int8.onnx",
            "joiner.int8.onnx",
            "tokens.txt",
            "bpe.vocab",
        ),
        capabilities=_PARAKEET_CAPS,
        license="CC-BY-4.0",
    ),
    ModelSpec(
        "qwen3-asr-1.7b",
        "Qwen3-ASR 1.7B · 中文最准",
        "mccma/sherpa-onnx-qwen3-asr-1.7B-q8-2026-12-10",
        2307646482,
        "中文 / 粤语 / 中英混杂；需伴生 ForcedAligner，CPU 上很慢",
        engine=ENGINE_QWEN3,
        required_files=(
            _pinned(
                "conv_frontend.onnx",
                48080441,
                "fa894a4ba53da6a4238f2a6ca0b09362e505d39cecbd646051b033e2e8d7e2fb",
            ),
            _pinned(
                "encoder.int8.onnx",
                314222162,
                "436fbd910a0c8914851e5ac1354e807be9f283d08a5da728adaa609731c41469",
            ),
            # decoder.int8.onnx 是图，权重在同目录的 .data 里；两个都要，而且
            # ``decoder.q8a4g4.onnx.data`` 严禁改名（名字写在图的张量里）。
            _pinned(
                "decoder.int8.onnx",
                894226,
                "3fe2fa1e02234e073802f1518dcdee52f7de71da5760aec1bedba0871b5ab385",
            ),
            _pinned(
                "decoder.q8a4g4.onnx.data",
                1939988480,
                "67cc4a922100d65b77e87f0a41bf28b579cd2aa1a633625eeaa7b15c8c66ef6f",
            ),
        )
        + _TOKENIZER_FILES,
        allow_patterns=(
            "conv_frontend.onnx",
            "encoder.int8.onnx",
            "decoder.int8.onnx",
            "decoder.q8a4g4.onnx.data",
            *_TOKENIZER_ALLOW,
        ),
        companions=("qwen3-forced-aligner-0.6b",),
        capabilities=_QWEN3_CAPS,
        license="Apache-2.0",
    ),
    ModelSpec(
        "qwen3-asr-0.6b",
        "Qwen3-ASR 0.6B · 中文，快一档",
        "csukuangfj2/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25",
        987015347,
        "体积不到 1.7B 的一半，准确率略低",
        engine=ENGINE_QWEN3,
        required_files=(
            _pinned(
                "conv_frontend.onnx",
                44148281,
                "d22dc4423e0940e49884e903d2ea2f7e5567c14fc1aed97e4e26d6b8f208ef9e",
            ),
            _pinned(
                "decoder.int8.onnx",
                755914231,
                "4f6885be5959ae26af3089d38ee7972c5fafbeeb1cf8d5e76eab6d8b61ca5771",
            ),
            _pinned(
                "encoder.int8.onnx",
                182491662,
                "60748d3e6744a57c9c91e1b17424a6c2990567e8adceb0783940c03ed98fa9d9",
            ),
        )
        + _TOKENIZER_FILES,
        allow_patterns=(
            "conv_frontend.onnx",
            "encoder.int8.onnx",
            "decoder.int8.onnx",
            *_TOKENIZER_ALLOW,
        ),
        companions=("qwen3-forced-aligner-0.6b",),
        capabilities=_QWEN3_CAPS,
        license="Apache-2.0",
    ),
)

#: 伴生组件：不在设置页单独出一行，但**参与**下载、校验、体积与引用计数。
COMPONENT_SPECS: tuple[ModelSpec, ...] = (
    ModelSpec(
        "qwen3-forced-aligner-0.6b",
        "Qwen3-ForcedAligner 0.6B · 词级时间戳",
        "valoomba/Qwen3-ForcedAligner-0.6B-ONNX",
        1048397349 + 11429733 + 1671853 + 2776833 + 5725 + 357 + 1591 + 1008 + 12696 + 143,
        "Qwen3 的词级时间轴全靠它；1.7B 与 0.6B 共用同一份",
        engine=ENGINE_QWEN3,
        required_files=(
            _pinned(
                "onnx/model_q4.onnx",
                1048397349,
                "59b528896d70b34e57838e160d16d5f7cfc02d86c7c6ad46cdc57c25c15497b7",
            ),
            _pinned(
                "tokenizer.json",
                11429733,
                "e95e4127f5ea82f89695f00bb3c143eb7edd411e6096e27ff56319397f481e77",
            ),
            _pinned(
                "merges.txt",
                1671853,
                "8831e4f1a044471340f7c0a83d7bd71306a5b867e95fd870f74d0c5308a904d5",
            ),
            _pinned(
                "vocab.json",
                2776833,
                "ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910",
            ),
            _pinned(
                "config.json",
                5725,
                "91f38394bd8117ad2ccbdfc0942d9c100a7482d4c43688674ef2a40fe64eb061",
            ),
            _pinned(
                "preprocessor_config.json",
                357,
                "0443a40d411d3caad769e7b59971fa6eae75926ed4b7e337e60da909eb38c1f7",
            ),
        ),
        allow_patterns=(
            "onnx/model_q4.onnx",
            "tokenizer.json",
            "merges.txt",
            "vocab.json",
            "config.json",
            "preprocessor_config.json",
            "added_tokens.json",
            "special_tokens_map.json",
            "tokenizer_config.json",
            "generation_config.json",
        ),
        license="Apache-2.0",
    ),
    ModelSpec(
        "lid-whisper-tiny",
        "Whisper-tiny LID · 语种识别",
        "csukuangfj/sherpa-onnx-whisper-tiny",
        12937772 + 89855401 + 816730,
        "auto 引擎 + auto 语种且本地有两个以上引擎时才用",
        engine="lid",
        subdir="lid",
        required_files=(
            _pinned(
                "tiny-encoder.int8.onnx",
                12937772,
                "d24fb083ae3b1041fc24e97971d60e280c9342201fbb67b0ab428a8b4a51a434",
            ),
            _pinned(
                "tiny-decoder.int8.onnx",
                89855401,
                "d2fece8dd42771f1df975c6c0445770d0c292bf7547c2cae04a6c0cc57540925",
            ),
            _pinned(
                "tiny-tokens.txt",
                816730,
                "b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126",
            ),
        ),
        allow_patterns=(
            "tiny-encoder.int8.onnx",
            "tiny-decoder.int8.onnx",
            "tiny-tokens.txt",
        ),
        license="MIT",
    ),
    ModelSpec(
        "silero-vad",
        "Silero VAD · 静音切分",
        "csukuangfj/vad",
        1807522,
        "LID 抽样与长音频切片都靠它",
        engine="vad",
        subdir="vad",
        required_files=(ModelFile("silero_vad.onnx", MB),),
        allow_patterns=("silero_vad.onnx",),
        license="MIT",
    ),
)

DEFAULT_MODEL = "large-v3-turbo"

_BY_NAME = {spec_.name: spec_ for spec_ in (*SPECS, *COMPONENT_SPECS)}
_ALIASES = {
    # 用户可能在配置里写 faster-whisper 的别名
    "large-v3-turbo-ct2": "large-v3-turbo",
    "turbo": "large-v3-turbo",
    "large": "large-v3",
    "large-v2": "large-v3",
    # 引擎名直接当模型名的简写
    "parakeet": "parakeet-tdt-0.6b-v3",
    "parakeet-v3": "parakeet-tdt-0.6b-v3",
    "parakeet-tdt": "parakeet-tdt-0.6b-v3",
    "qwen3": "qwen3-asr-1.7b",
    "qwen3-1.7b": "qwen3-asr-1.7b",
    "qwen3-0.6b": "qwen3-asr-0.6b",
    "aligner": "qwen3-forced-aligner-0.6b",
    "lid": "lid-whisper-tiny",
    "vad": "silero-vad",
}
