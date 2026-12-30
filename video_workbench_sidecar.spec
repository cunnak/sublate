# -*- mode: python ; coding: utf-8 -*-
"""专用零 GPL Sidecar 的打包定义（S3，PyInstaller one-folder）。

## 与根目录 `video_workbench.spec` 的三处有意差异

| | `video_workbench.spec`（旧的 pywebview 桌面版） | 本文件（S3 专用 Sidecar） |
|---|---|---|
| 入口 | `video_workbench/desktop.py`（顶层 `import webview`） | `video_workbench/sidecar_entry.py`（零 webview） |
| 网页资源 | 打 `video_workbench/web`（本地 `file://` 加载） | **不打**：界面由 Electron 壳提供，Python 侧只跑 RPC |
| 产物名 | `VideoWorkbench` | `VideoWorkbenchSidecar` |

## 为什么必须换入口

`desktop.py` 顶层 `import webview` 与 `from bili_scribe.desktop import …`。S3 的
Sidecar 要排除 webview / pythonnet / clr_loader / WebView2Loader（Electron 自带
Chromium，再背一份 WebView2 没有意义，而且那是零 GPL 面之外的东西）。入口若仍是
`desktop.py`，`excludes` 就只剩一句空话——打包当场 `ModuleNotFoundError`。

## 为什么 `web` 不打

Electron 壳从 `desktop/src` 出界面，Python 侧没有任何地方读 `video_workbench/web`
（那条路只属于 pywebview 版）。打进去等于白背几 MB，还会让人误以为 Sidecar 能单独
当桌面程序跑。

## 第二道硬过滤为什么必要

`excludes` 只作用于「Python 模块」，拦不住 PyInstaller 的隐式 hook 与
`collect_all()` 从 `.libs/` 里拖进来的二进制：CUDA 运行库（cublas/cudnn/…）由
`models_root/cuda` 外部供给，绝不随包分发（否则 +500~700 MB）；`av`（PyAV 自带
libx264/libx265，那是 GPL 侧的编解码器）与 `pythonnet`/`WebView2Loader` 同理。
所以对 `a.binaries` 与 `a.datas` 各扫一遍文件名。

构建：`scripts/build_desktop_release.py`（本文件不自己跑，也不该被手工调用）
"""

import os
from pathlib import Path

from PyInstaller.utils.hooks import collect_all, collect_submodules

ROOT = Path(SPECPATH).resolve()  # noqa: F821  (PyInstaller 注入)
PKG = ROOT / "video_workbench"
ENTRY = PKG / "sidecar_entry.py"

# ---------------------------------------------------------------- 数据文件
# 只带 `resources`：提示词真源（6 份字节锁 txt + 10 份 md）、演示素材、图标、
# 清单文件、导出模板。**不带 `web`** —— 见上面第三段。
datas = [
    (str(PKG / "resources"), "video_workbench/resources"),
]

binaries = []
hiddenimports = [
    # `--sidecar-pipe` 的入口是运行时才 import 的，静态分析看不到
    "video_workbench.app.sidecar",
    # `--check` 走 service，`--roles` 走 roles_payload：两条都在函数体内 import
    "video_workbench.app.service",
    "video_workbench.config",
    # `--asr-worker` 同理
    "video_workbench.workers.asr_worker",
    # 引擎在 `asr_worker` 顶层被 import（`from .asr_engines import get_engine`），
    # 但 spec 里那个名字是包而不是具体模块；`_WANT` 只收第三方包，收不到它们。
    # 少一条的后果是冻结态选 parakeet 时报 UNSUPPORTED——而源码态一切正常。
    "video_workbench.workers.asr_engines",
    "video_workbench.workers.asr_engines.base",
    # Batch 3 之后只剩一套引擎：CrispASR 是外部子进程，Python 侧只有命令拼装、
    # stderr 解析与 LID。旧的四套（onnx_utils / whisper / parakeet / qwen3 /
    # qwen3_aligner）已随 faster-whisper / sherpa-onnx 一起删除——把它们留在
    # hiddenimports 里不会报错，但会让 PyInstaller 去找不存在的模块，构建日志里
    # 刷一片「hidden import not found」，把真正的缺失项淹掉。
    "video_workbench.workers.asr_engines.crispasr",
    "video_workbench.workers.asr_engines.crispasr_parser",
    # 底座状态/安装/探活：`crispasr_runtime` 在 service 与 engine 两侧都用到，
    # 且它自己按需 import 子模块，静态分析收不全。
    "video_workbench.infra.crispasr_runtime",
    # 模型下载腿（Batch 2 起不再走 huggingface_hub）。
    "video_workbench.infra.http_download",
    # Phase 4A：LID 在 `core/asr_router` 的函数体内 import（那里是懒加载，静态
    # 分析看不到）。漏这条的后果是冻结态 auto 路由永远报「语种识别模型没下载」，
    # 而源码态一切正常 —— 与上面 qwen3_aligner 同族。
    "video_workbench.workers.asr_engines.lid",
    # `--mcp` 只在 sidecar_entry._run_mcp() 的函数体内 import，静态分析看不到
    "video_workbench.mcp_server",
    # R1–R5 新增的安全/并发/媒体子模块（静态 import，显式兜底；与 video_workbench.spec 同步）。
    "video_workbench.infra.config_security",
    "video_workbench.infra.pipe_security",
    "video_workbench.infra.process_lease",
    "video_workbench.infra.http_policy",
    "video_workbench.infra.crispasr_zip",
    "video_workbench.infra.picked_dirs",
    "video_workbench.app.job_finish_fields",
    "video_workbench.app.jobs_errors",
    "video_workbench.app.service_progress",
    "video_workbench.core.bbdown_net",
    "video_workbench.core.clip_longform_cluster",
    "video_workbench.core.downloader_runner",
    "video_workbench.core.exporter_view",
    "video_workbench.core.modes.coord_step_rerun_redispatch",
    "video_workbench.core.nle_xml",
    "video_workbench.core.reframe_smoothing",
    "video_workbench.core.transcriber_runner",
    "video_workbench.workers.download_worker_utils",
]

# 子进程与下载腿要用的重依赖：装了就收，没装就别拦着构建（会打一条警告）。
#
# **ASR 侧一个都不该在这里。** CrispASR 是外部二进制，Python 侧零推理依赖；
# 原来那五项（faster_whisper / ctranslate2 / onnxruntime / sherpa_onnx /
# tokenizers）合计约 400 MB，收进包里的唯一效果是把安装包撑大——而它们对应的
# 代码在 Batch 3 已经全部删除。留一项在这里不会让构建失败，只会让包白白变胖。
_WANT = (
    "cv2",
    "yt_dlp",
)
for _name in _WANT:
    try:
        __import__(_name)
    except Exception:  # pragma: no cover - 打包机可能没装
        print(f"[spec-sidecar] 跳过缺失依赖：{_name}")
        continue
    try:
        _d, _b, _h = collect_all(_name)
        datas += _d
        binaries += _b
        hiddenimports += _h
    except Exception as _exc:  # pragma: no cover
        print(f"[spec-sidecar] collect_all({_name}) 失败：{_exc}")
        hiddenimports += collect_submodules(_name)

# ---------------------------------------------------------------- 分析
a = Analysis(  # noqa: F821
    [str(ENTRY)],
    pathex=[str(ROOT)],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    # `excludes` 只作用于 Python 模块，二进制另见下面的第二道过滤。
    # 逐个点名而不是靠 `nvidia.*` 通配：`webview` 与 `pythonnet` 是**零 GPL 面的
    # 硬要求**，名字被拼错或改名时必须当场看得见，不能被一条通配悄悄吞掉。
    excludes=[
        # **旧引擎一律排除。** 它们已从 requirements 与代码里删除，但只要打包机
        # 上还留着历史安装（升级用户的 venv 很常见），PyInstaller 的依赖分析就会
        # 把它们拖进来——`excludes` 是唯一能挡住「包凭空变胖」的地方。
        "faster_whisper",
        "ctranslate2",
        "onnxruntime",
        "sherpa_onnx",
        "tokenizers",
        # torch 从来不是本项目的依赖；列在这里是因为 opencv / yt_dlp 的某些可选
        # 后端会间接拉它，而 torch 一家就有 2 GB+。
        "torch",
        "torchaudio",
        # 零 GPL / 零 .NET 面
        "webview",
        "pythonnet",
        "clr_loader",
        # 自带 libx264/libx265 的 GPL 侧编解码器（本程序不调 PyAV）
        "av",
        # 打包环境里不需要的东西
        "pytest",
        "tests",
        "tkinter",
        "matplotlib",
        "IPython",
        "notebook",
        # CUDA 运行库由 models_root/cuda 外部供给
        "nvidia",
        "nvidia.cublas",
        "nvidia.cudnn",
    ],
    noarchive=False,
)

# ---------------------------------------------------------------- 第二道硬过滤
# 匹配用**子串**而不是前缀：CUDA 的 DLL 既有 `cublas64_12.dll` 也有
# `nvidia/cublas/bin/cublas64_12.dll`，PyAV 的编解码器叫 `libx264-…-win64.dll`，
# pythonnet 的宿主叫 `Python.Runtime.dll` —— 前缀匹配会漏掉后两种。
_BANNED_SUBSTRINGS = (
    # CUDA 运行库（+500~700 MB，且版本由用户机器决定）
    "cublas",
    "cudnn",
    "cudart",
    "nvrtc",
    "cufft",
    "cusparse",
    "cusolver",
    "curand",
    "nvjitlink",
    # GPL 侧编解码器（xvid 也是 GPL：libxvidcore）
    "libx264",
    "libx265",
    "libxvid",
    # 零 GPL / 零 .NET 面
    "webview",
    "pythonnet",
    "clr_loader",
    "python.runtime",
    "webview2loader",
    # PyAV 本体
    os.sep + "av" + os.sep,
    "av.libs",
    # 旧引擎（Batch 3 已删除；这两道过滤是防打包机上残留的历史安装偷渡进来）
    "faster_whisper",
    "ctranslate2",
    "onnxruntime",
    "sherpa_onnx",
    "tokenizers",
    # **推理底座绝不随主包分发。** CrispASR 严格按需下载到
    # models_root/runtimes/crispasr/，由 SHA-256 校验；主包多背一个 36 MB 的
    # crispasr.exe（外加 ggml-vulkan.dll 的几十 MB）既没必要，也会让
    # 「装了就有、没装也能用 CPU」这条产品承诺变成两套互相矛盾的现实。
    "crispasr.exe",
)


def _banned(label: str) -> bool:
    """这个条目是不是该被剔掉（label 是 `(dest, src, typecode)` 里的 `dest`）。

    **LGPL 一律放行**：LGPL 与 GPL 是合法分界，BtbN 那份 ffmpeg 就是 LGPL 的。
    这里的名字过滤只服务「别把 GPL 侧与 CUDA 背进包」，不该顺手把 LGPL 也切掉。
    """
    low = str(label).replace("/", os.sep).lower()
    if "lgpl" in low:
        return False
    return any(needle in low for needle in _BANNED_SUBSTRINGS)


def _filter(entries, what: str):
    kept = []
    for entry in entries:
        label = entry[0]
        if _banned(label):
            print(f"[spec-sidecar] 剔除 {what}：{label}")
            continue
        kept.append(entry)
    return kept


a.binaries = _filter(a.binaries, "binary")  # noqa: F821
a.datas = _filter(a.datas, "data")  # noqa: F821

pyz = PYZ(a.pure)  # noqa: F821

exe = EXE(  # noqa: F821
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="VideoWorkbenchSidecar",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    # Sidecar 由 Electron 主进程以子进程方式拉起，必须无控制台（否则每次启动
    # 闪一个黑窗）；诊断信息进 `--check` 的 JSON 与 exe 旁的日志。
    console=False,
    icon=str(PKG / "resources" / "icon.ico"),
    manifest=str(PKG / "resources" / "VideoWorkbench.manifest"),
)
coll = COLLECT(  # noqa: F821
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    name="VideoWorkbenchSidecar",
)
