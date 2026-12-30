# -*- mode: python ; coding: utf-8 -*-
"""VideoWorkbench 打包定义（PyInstaller one-folder）。

三条硬约束（方案书 §0）决定了这个文件长什么样：

1. **不打包 FFmpeg / 字体 / whisper 模型**——只打包"程序本身 + 它 import 的东西"。
   FFmpeg 由用户在设置里指路径（或首次启动向导里装），模型走 `models_root`，
   字体用系统已装的。装包体积因此可控，也不会踩字体/模型的许可问题。
2. **网页资源按目录整份带上**（`video_workbench/web`、`resources`）。窗口加载的是
   本地 `file://` 的 index.html，少一个 css 就是白屏，所以整目录收比逐文件列稳。
3. **语音识别跑在同一个 exe 的子进程里**（`--asr-worker`），引擎是外部二进制的
   CrispASR（按需下载、SHA-256 校验），Python 侧零推理依赖；`cv2` / `yt_dlp` 这类
   重依赖用 `collect_all` 收干净，缺哪个也别让构建挂掉（开发机与打包机可能不同）。

构建：`scripts/build_wb.py`（会先跑 make_wb_icon.py 再调本文件）
"""

import os
from pathlib import Path

from PyInstaller.utils.hooks import collect_all, collect_submodules

ROOT = Path(SPECPATH).resolve()  # noqa: F821  (PyInstaller 注入)
PKG = ROOT / "video_workbench"

# ---------------------------------------------------------------- 数据文件
# 网页与提示词模板必须原样落进包：它们是运行时读的，不是 import 的。
datas = [
    (str(PKG / "web"), "video_workbench/web"),
    (str(PKG / "resources"), "video_workbench/resources"),
]

binaries = []
# webview.* 是 pywebview 入口自身（desktop.py 顶层 import webview）的隐式导入。
# 其余条目与 video_workbench_sidecar.spec 的 hiddenimports 保持同步：这些模块只在
# 函数体内或子进程字符串里被 import（--asr-worker 走 python -m、--mcp 在函数体内），
# 静态分析看不到 —— 少一条，冻结态那条路就报 UNSUPPORTED / ModuleNotFoundError。
hiddenimports = [
    "webview.platforms.edgechromium",
    "webview.platforms.winforms",
    "video_workbench.app.sidecar",
    "video_workbench.app.service",
    "video_workbench.config",
    "video_workbench.workers.asr_worker",
    "video_workbench.workers.asr_engines",
    "video_workbench.workers.asr_engines.base",
    "video_workbench.workers.asr_engines.crispasr",
    "video_workbench.workers.asr_engines.crispasr_parser",
    "video_workbench.infra.crispasr_runtime",
    "video_workbench.infra.http_download",
    "video_workbench.workers.asr_engines.lid",
    "video_workbench.mcp_server",
    # R1–R5 新增的安全/并发/媒体子模块（都是静态 import，列在这里是显式兜底）。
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

# ASR 子进程要用到的重依赖：装了就收，没装就别拦着构建（会打一条警告）。
#
# **ASR 侧零 Python 推理依赖。** CrispASR 是外部二进制、按需下载；faster-whisper /
# ctranslate2 / onnxruntime / huggingface_hub 全部退役（后者连运行时 import 都没了，
# 下载腿改走 infra/http_download）。
_WANT = (
    "cv2",
    # 下载靠 yt-dlp，缺了它状态条会诚实地写「缺少 yt-dlp」而下载按钮点了就失败
    "yt_dlp",
)
for name in _WANT:
    try:
        __import__(name)
    except Exception:  # pragma: no cover - 打包机可能没装
        print(f"[spec] 跳过缺失依赖：{name}")
        continue
    try:
        d, b, h = collect_all(name)
        datas += d
        binaries += b
        hiddenimports += h
    except Exception as exc:  # pragma: no cover
        print(f"[spec] collect_all({name}) 失败：{exc}")
        hiddenimports += collect_submodules(name)

# ---------------------------------------------------------------- 分析
a = Analysis(  # noqa: F821
    [str(PKG / "desktop.py")],
    pathex=[str(ROOT)],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    # 打包环境里不需要的东西：测试、静态检查、交互式工具；
    # CUDA 运行库由 models_root/cuda 外部供给，绝不随包分发（否则 +500~700 MB）。
    excludes=[
        # 旧引擎（Batch 3 已删除；挡的是打包机上的历史安装被依赖分析拖进来）
        "faster_whisper",
        "ctranslate2",
        "onnxruntime",
        "sherpa_onnx",
        "tokenizers",
        # torch 从来不是本项目的依赖；opencv / yt_dlp 的某些可选后端会间接拉它。
        "torch",
        "torchaudio",
        # 自带 libx264/libx265 的 GPL 侧编解码器（本程序不调 PyAV）
        "av",
        "pytest",
        "tests",
        "tkinter",
        "matplotlib",
        "IPython",
        "notebook",
        "nvidia",
        "nvidia.cublas",
        "nvidia.cudnn",
    ],
    noarchive=False,
)

# PyInstaller 的隐式 hook 仍可能把 nvidia-* wheel 里的 DLL 拖进 binaries，
# 这里按文件名前缀硬过滤，保证 dist 体积维持原有量级。
_CUDA_LIB_PREFIXES = (
    "cublas",
    "cudnn",
    "cudart",
    "nvrtc",
    "cufft",
    "cusparse",
    "cusolver",
    "curand",
    "nvjitlink",
)
_kept_binaries = []
for _entry in a.binaries:  # noqa: F821
    _base = os.path.basename(str(_entry[0])).lower()
    if _base.startswith(_CUDA_LIB_PREFIXES):
        print(f"[spec] 剔除 CUDA 运行库：{_entry[0]}")
        continue
    _kept_binaries.append(_entry)
a.binaries = _kept_binaries

pyz = PYZ(a.pure)  # noqa: F821

exe = EXE(  # noqa: F821
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="VideoWorkbench",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,  # 桌面程序：不弹黑窗（诊断信息进日志，见 infra/log.py）
    icon=str(PKG / "resources" / "icon.ico"),
    manifest=str(PKG / "resources" / "VideoWorkbench.manifest"),
)
coll = COLLECT(  # noqa: F821
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    name="VideoWorkbench",
)
