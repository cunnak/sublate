"""首次启动向导：六件事的环境检测。

打出来的 exe 要在**一台没装过开发环境**的 Windows 上跑起来，这六件事任何
一件缺了，用户看到的就是"点了没反应"：

============  ====================================================
WebView2      pywebview 的窗口层。缺了是白窗或 COM 异常，**不是**报错框
FFmpeg        抽帧/转码/烧字幕/合并全靠它；缺了只有"导出失败"
ASR 模型      缺了转录按钮转两下就失败（模型 1.6GB，不能随包发）
CUDA 转录     有 N 卡时能否走 GPU；缺运行库可一键装，不加也不阻塞（CPU 兜底）
B 站登录      没登录只能手动导入本地文件，解析链接会被 403
LLM           key 没配就只有规则兜底文案，没有总结/翻译/切片提示
============  ====================================================

设计取舍：

1. **只体检、不代劳**。模型下载走 `transcribe.model.download`（有进度、可取消），
   FFmpeg 让用户自己装了指路径（许可与体积都不允许我们代发，方案书 §0）。
   向导负责"告诉你在哪一步、缺什么、点哪里"，不重复实现一遍下载器。
2. **状态三态而不是两态**：``ok`` / ``todo``（还没做，但能一键做）/
   ``missing``（缺了得用户自己装，我们给地址）。两态会把"模型没下"和
   "FFmpeg 没装"说成同一件事，用户按提示点半天也没用。
3. **不因为缺东西就不让进**。``ready`` 只用于界面提示；用户可以先跳过，
   用能用的部分（手动导入 + 已有字幕）先跑起来。
"""

from __future__ import annotations

import os
import sys
from pathlib import Path
from typing import Any

from video_workbench.infra.ffmpeg import find_binary, resolve_binary

# WebView2 Evergreen Runtime 的固定 GUID（微软官方文档里那个）
WEBVIEW2_GUID = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
WEBVIEW2_URL = "https://developer.microsoft.com/microsoft-edge/webview2/"
FFMPEG_URL = "https://www.gyan.dev/ffmpeg/builds/"
STEP_IDS = ("webview2", "ffmpeg", "model", "cuda", "bili", "llm")

#: 内置示例素材目录。形状与 ``core/prompt_source.py`` 的 ``PROMPT_DIR`` 一致：
#: 包内固定位置 + 一个环境变量覆盖口（测试要在同一个进程里指向临时目录）。
#:
#: 为什么要有这段素材：干净机器上「导入 → 转录 → 总结 → 导出」这条闭环没有输入，
#: 用户第一步就得自己找视频。这一段 15–20 秒、带真人中文语音的短片，让首次启动
#: 向导能在 3 分钟里把闭环走完一次。
DEMO_DIR_ENV = "WB_DEMO_DIR"
DEMO_DIR = Path(__file__).resolve().parents[1] / "resources" / "demo"
DEMO_VIDEO_NAME = "demo_intro.mp4"
DEMO_NOTE_NAME = "demo_intro.txt"

#: 英文版素材（Phase 2）。中文界面用上面那对，英文界面用这一对。
#:
#: **为什么需要第二份而不是给第一份配字幕。** 演示素材的用途是「三分钟走完一次闭环」，
#: 转录那一步要能听出字来：拿中文语音喂 Parakeet（只支持英文与欧洲语言）会转出乱码，
#: 用户第一次见到这个产品就学到"它不准"。英文界面默认引擎正是 Parakeet（D7.5 第 2 条），
#: 所以英文演示素材必须是真英文语音。
DEMO_VIDEO_NAME_EN = "demo_intro_en.mp4"
DEMO_NOTE_NAME_EN = "demo_intro_en.txt"


def demo_dir() -> Path:
    """示例素材目录。每次现读环境变量——理由同 ``PROMPT_DIR``：测试要能来回切。"""
    raw = str(os.environ.get(DEMO_DIR_ENV) or "").strip()
    return Path(raw) if raw else DEMO_DIR


def wants_english(language: Any = "") -> bool:
    """这个语言标记算不算「英文界面」。空值返回 False（走中文/原版那一支）。"""
    return str(language or "").strip().lower().startswith("en")


def demo_names(language: Any = "") -> tuple[str, str]:
    """按语言挑（视频名, 说明文件名）。

    只认 ``en`` 前缀：``en-US`` / ``en_GB`` / ``en`` 都走英文版，其余一律原版。
    这样将来加日文界面时，没配日文素材的那一支自然落回中文版——**回退是默认行为**，
    不需要每个调用点各写一遍 if。
    """
    if wants_english(language):
        return DEMO_VIDEO_NAME_EN, DEMO_NOTE_NAME_EN
    return DEMO_VIDEO_NAME, DEMO_NOTE_NAME


def demo_path(language: Any = "") -> Path:
    """示例素材视频的绝对路径。**不判断存在性**——调用方要能区分「没配」与「配了但没文件」。

    ``language`` 缺省为空 = 原版（中文）那一份，所以既有零参调用点行为逐字不变。
    """
    return demo_dir() / demo_names(language)[0]


def demo_state(language: Any = "") -> dict[str, Any]:
    """示例素材在不在：``{"available": bool, "path": str, "language": str}``。

    ``path`` 恒返回（即使文件不在）：界面要能把它显示成「本该在这里」，
    否则用户报「没有示例」时没人知道该去哪儿找。

    **英文版缺失时平滑回退到原版。** 这条不是宽容，是必需：打包漏了一个 mp4 时，
    英文界面该继续能演示（用户看不出差别），而不是整块素材消失。回退后
    ``language`` 报的是**实际选中那份**的语种，调用方据此就能知道发生了回退。
    """
    target = demo_path(language)
    used = "en" if wants_english(language) else "zh"
    try:
        ok = target.is_file() and target.stat().st_size > 0
    except OSError:
        ok = False
    if not ok and used == "en":
        fallback = demo_path("")
        try:
            ok = fallback.is_file() and fallback.stat().st_size > 0
        except OSError:
            ok = False
        if ok:
            target, used = fallback, "zh"
    return {"available": ok, "path": str(target), "language": used}


# ============================================================ 单项体检


def webview2_version() -> str:
    """读 WebView2 运行库版本号；没装返回空串。

    先查注册表（安装了就一定在），再退回扫目录——有些精简版系统的注册表项
    被清理过，但文件还在。
    """
    if os.name != "nt":
        return ""
    try:
        import winreg
    except Exception:  # pragma: no cover - 非 Windows
        return ""
    candidates = [
        (
            winreg.HKEY_LOCAL_MACHINE,
            rf"SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{WEBVIEW2_GUID}",
        ),
        (
            winreg.HKEY_LOCAL_MACHINE,
            rf"SOFTWARE\Microsoft\EdgeUpdate\Clients\{WEBVIEW2_GUID}",
        ),
        (
            winreg.HKEY_CURRENT_USER,
            rf"Software\Microsoft\EdgeUpdate\Clients\{WEBVIEW2_GUID}",
        ),
    ]
    for root, key in candidates:
        try:
            with winreg.OpenKey(root, key) as handle:
                value, _ = winreg.QueryValueEx(handle, "pv")
                if value:
                    return str(value)
        except OSError:
            continue
    for base in (
        r"C:\Program Files (x86)\Microsoft\EdgeWebView\Application",
        r"C:\Program Files\Microsoft\EdgeWebView\Application",
    ):
        folder = Path(base)
        if folder.is_dir():
            versions = sorted((p.name for p in folder.iterdir() if p.is_dir()), reverse=True)
            if versions:
                return versions[0]
    return ""


def _resolve_cfg_path(cfg: Any, prop_name: str, storage_attr: str) -> str:
    """读取配置路径：优先用 WorkbenchConfig 已展开属性，回退 storage 原始串并展开环境变量与家目录。"""
    raw = getattr(cfg, prop_name, None)
    if not raw:
        raw = getattr(getattr(cfg, "storage", None), storage_attr, "")
    text = str(raw or "").strip()
    if not text:
        return ""
    return os.path.expanduser(os.path.expandvars(text))


def ffmpeg_path(cfg: Any) -> str:
    """FFmpeg 位置：配置目录 → 内置目录 → PATH，找不到返回空串。

    解析顺序只有一份，在 :func:`infra.ffmpeg.resolve_binary` 里。这里以前自己写了
    一遍三段探测，于是「配置指了目录、但目录里没有 exe」时它会静默退回 PATH，
    和下载侧看到的不是同一份答案。
    """
    found = find_binary("ffmpeg", _resolve_cfg_path(cfg, "ffmpeg_dir", "ffmpeg_dir"))
    return found or ""


def ffmpeg_source(cfg: Any, resolved_path: str | None = None) -> str:
    """FFmpeg 从哪来：``configured`` / ``bundled`` / ``path`` / ``missing``。

    给 :func:`report` 用，单一真源仍是 :func:`infra.ffmpeg.resolve_binary`——
    这里不再自己写一遍三档探测（那是同一个问题的第二份答案，迟早对不上）。

    ``resolved_path`` 是调用方已经算出来的路径。``resolve_binary`` 只按名字查，
    所以它报 missing 而调用方手上确实有路径时（测试把 :func:`ffmpeg_path` patch 掉了、
    或配置给的绝对路径在别的盘符），仍按 ``configured`` 报——免得出现
    「有路径但来源是 missing」这种自相矛盾。
    """
    _resolved, source = resolve_binary("ffmpeg", _resolve_cfg_path(cfg, "ffmpeg_dir", "ffmpeg_dir"))
    if source != "missing":
        return source
    return "configured" if str(resolved_path or "").strip() else "missing"


def model_state(cfg: Any) -> dict[str, Any]:
    """当前选中的 ASR 模型下了没有。"""
    from video_workbench.infra import models as models_mod

    root = _resolve_cfg_path(cfg, "models_root", "models_root")
    want_raw = str(
        getattr(getattr(cfg, "transcribe", None), "model", "") or models_mod.DEFAULT_MODEL
    ).strip()
    try:
        want = models_mod.spec(want_raw).name
    except Exception:  # noqa: BLE001 - 未知模型名按原样查表，不把体检拖崩
        want = want_raw
    rows = models_mod.list_status(root)
    row = next((item for item in rows if item.get("name") == want), None)
    return {
        "name": want,
        "downloaded": bool(row and row.get("downloaded")),
        "bytes": int((row or {}).get("bytes_on_disk") or (row or {}).get("bytes") or 0),
        "models": [
            {
                "name": item.get("name"),
                "downloaded": bool(item.get("downloaded")),
                "bytes": int(item.get("bytes_on_disk") or item.get("bytes") or 0),
            }
            for item in rows
        ],
    }


def bili_state(gateway: Any) -> dict[str, Any]:
    """B 站登录态。注意我们**复用 bili-scribe 的登录**，这里只报告，不发起登录。"""
    try:
        logged = bool(gateway.is_logged_in())
    except Exception:  # noqa: BLE001 - 登录态查不到按未登录处理，别让向导崩
        logged = False
    who = ""
    if logged:
        try:
            identity = gateway.identity() or {}
            if isinstance(identity, dict):
                for key in ("name", "uname", "nickname", "username"):
                    if identity.get(key):
                        who = str(identity[key])
                        break
            else:  # 万一以后换成对象
                who = str(getattr(identity, "name", "") or "")
        except Exception:  # noqa: BLE001
            who = ""
    return {"logged_in": logged, "who": who}


def llm_state(cfg: Any) -> dict[str, Any]:
    key = str(getattr(cfg.llm, "api_key", "") or "")
    return {
        "configured": bool(key.strip()),
        "model": str(getattr(cfg.llm, "model", "") or ""),
        "base_url": str(getattr(cfg.llm, "base_url", "") or ""),
    }


# ============================================================ 汇总


def _step(
    step_id: str,
    title: str,
    status: str,
    detail: str,
    *,
    hint: str = "",
    action: dict[str, Any] | None = None,
    secondary_action: dict[str, Any] | None = None,
    detail_code: str = "",
    detail_params: dict[str, Any] | None = None,
    hint_code: str = "",
) -> dict[str, Any]:
    """一步检测结果。

    ``title`` / ``detail`` / ``hint`` 是**给今天的中文界面看的成品句**，一个字节都不许动
    （``tests/wb/test_onboard.py`` 逐字比过它们）。``title_code`` / ``detail_code`` /
    ``detail_params`` / ``hint_code`` 是 S2-B 追加的四个键：码是稳定标识，参数是那句
    成品句里随环境变化的那几个值（版本号、路径、模型名、显卡名…）。前端认码就本地化，
    不认就继续显示原文——两条路都成立，所以这里是**纯追加**，没有第二份文案真源。

    ``title_code`` 由 ``step_id`` 现推（每步只有一个标题，没有分支）；``detail_code``
    必须由调用方给，因为同一步的不同状态分支是不同的句子，推不出来。
    """
    return {
        "id": step_id,
        "title": title,
        "status": status,
        "detail": detail,
        "hint": hint,
        "action": action,
        "secondary_action": secondary_action,
        "title_code": f"onboard.step.{step_id}.title",
        "detail_code": detail_code,
        "detail_params": dict(detail_params) if detail_params else {},
        "hint_code": hint_code,
    }


def cuda_state(cfg: Any) -> dict[str, Any]:
    """CUDA 运行库状态；单独一层，测试才能钉三态而不真去探显卡。"""
    from video_workbench.infra import resources as resources_mod

    return resources_mod.detect_nvidia_cuda(_resolve_cfg_path(cfg, "models_root", "models_root"))


def recommended_asr(cfg: Any) -> dict[str, Any]:
    """首启向导的「推荐引擎」一条（Phase 4A，D4.1 的界面侧表达）。

    **只读 cfg，不下载、不改配置、不探盘。** 这是向导首屏，用户还没做任何决定，
    在这里替他下载 3 GB 模型或改掉他的引擎字段，比不推荐更糟。

    分流规则只有一条：界面语言是英文 ⇒ 推荐 Parakeet（25 种欧洲语、纯 CPU 也快、
    671 MB）；其余 ⇒ 推荐 Qwen3-ASR 1.7B（中文/粤语/中英混杂最准）。
    这与 D4.1 的静态语种路由同源，但**判据是界面语言不是素材语种**——首启时
    还不知道用户要转什么，界面语言是唯一已知信号。

    ``has_nvidia`` 只影响 Whisper 那条备选的说明：Whisper 能吃 GPU，Qwen3 / Parakeet
    都是纯 CPU（D2.1 / D7.1），所以有显卡时 Whisper 的性价比会变，另外两个不会。
    """
    english = wants_english(getattr(getattr(cfg, "app", None), "language", ""))
    try:
        hw = cuda_state(cfg)
        has_nvidia = bool(hw.get("has_nvidia"))
    except Exception:  # noqa: BLE001 —— 探不到显卡不该让向导起不来
        has_nvidia = False
    if english:
        return {
            "engine": "parakeet",
            "model": "parakeet-tdt-0.6b-v3",
            "label": "Parakeet-TDT 0.6B v3",
            "reason": "界面语言是英文：它覆盖 25 种欧洲语言，纯 CPU 也快",
            "alternatives": ["large-v3-turbo"],
            "cpu_slow_warning": False,
            "note": "",
            "has_nvidia": has_nvidia,
        }
    return {
        "engine": "qwen3-asr",
        "model": "qwen3-asr-1.7b",
        "label": "Qwen3-ASR 1.7B",
        "reason": "中文 / 粤语 / 中英混杂最准；需要伴生对齐器，合计约 3.1 GB",
        "alternatives": ["qwen3-asr-0.6b", "large-v3-turbo"],
        # 实测（Phase 3 宿主机闭环）：纯 CPU 含加载与对齐约 1:1 实时，峰值 RSS 约 3.3–3.4 GB。
        # 这条是**能力事实**，不是"慢一点忍忍"的托词——8 GB 机器上应当改选 0.6B。
        "cpu_slow_warning": True,
        "note": "纯 CPU 约 1:1 实时（含加载与对齐），峰值内存约 3.3 GB；内存紧张可改选 0.6B",
        "has_nvidia": has_nvidia,
    }


def report(*, cfg: Any, gateway: Any, command_line: str = "", runtime: str = "") -> dict[str, Any]:
    """六项检测 + 汇总。

    ``command_line`` 由调用方给（exe 还是 `python -m`），只用于界面显示——
    用户报障时一眼能看出他跑的是哪个。

    ``runtime`` 是窗口外壳：``""``（不传，按 pywebview 老行为）或 ``"electron"``。
    Electron 版自带 Chromium，**不依赖 WebView2**，所以那一项不能算阻塞——
    否则干净机器上向导会指着一个用不上的运行库拦住用户。不传时逐字节等价于
    旧行为（``tests/wb/test_onboard.py`` 那 20 条守着）。
    """
    electron = str(runtime or "").strip().lower() == "electron"
    steps: list[dict[str, Any]] = []

    version = webview2_version()
    if electron:
        # Electron 壳自带 Chromium：没装 WebView2 也能正常开窗。状态取 "skipped"
        # （不是 "ok"）——没检测到就是没检测到，别把「不需要」写成「已就绪」。
        steps.append(
            _step(
                "webview2",
                "窗口运行库（WebView2）",
                "skipped",
                f"Electron 壳自带浏览器内核，不需要 WebView2（本机已装 {version}）"
                if version
                else "Electron 壳自带浏览器内核，不需要 WebView2",
                hint="",
                action=None,
                detail_code="onboard.step.webview2.detail.electron"
                if version
                else "onboard.step.webview2.detail.electron_unknown",
                detail_params={"version": version} if version else {},
            )
        )
    else:
        steps.append(
            _step(
                "webview2",
                "窗口运行库（WebView2）",
                "ok" if version else "missing",
                f"已装 WebView2 {version}" if version else "没找到 WebView2 运行库",
                hint="" if version else "不装它窗口是白的。装完重启本程序即可，设置不用动。",
                action=None if version else {"kind": "url", "url": WEBVIEW2_URL, "label": "去下载"},
                detail_code="onboard.step.webview2.detail.installed"
                if version
                else "onboard.step.webview2.detail.missing",
                detail_params={"version": version} if version else {},
                hint_code="" if version else "onboard.step.webview2.hint.missing",
            )
        )

    ffmpeg = ffmpeg_path(cfg)
    # source 是**附加键**（configured / bundled / path / missing）：界面可以据此说清
    # 「用的是你自己指的那份」还是「用的是安装包内置那份」，而既有键一个都不动。
    source = ffmpeg_source(cfg, ffmpeg) if ffmpeg else "missing"
    ffmpeg_step = _step(
        "ffmpeg",
        "FFmpeg",
        "ok" if ffmpeg else "missing",
        ffmpeg or "PATH 里没有 ffmpeg，配置里也没指目录",
        hint="" if ffmpeg else "下载解压后，在「设置 · 素材与缓存」里把目录指到 bin 文件夹。",
        action=None if ffmpeg else {"kind": "url", "url": FFMPEG_URL, "label": "去下载"},
        detail_code="onboard.step.ffmpeg.detail.found"
        if ffmpeg
        else "onboard.step.ffmpeg.detail.missing",
        # detail 原文是**可执行文件路径**，所以 path 就是它，source 说明用的是哪一份
        # （configured / bundled / path），与同一步上那个附加键 source 同源。
        detail_params={"path": ffmpeg, "source": source} if ffmpeg else {},
        hint_code="" if ffmpeg else "onboard.step.ffmpeg.hint.missing",
    )
    ffmpeg_step["source"] = source
    steps.append(ffmpeg_step)

    model = model_state(cfg)
    size_text = f"{model['bytes'] / (1024**3):.1f} GB" if model["bytes"] else "约 1.6 GB"
    steps.append(
        _step(
            "model",
            "语音模型",
            "ok" if model["downloaded"] else "todo",
            f"{model['name']} 已就绪"
            if model["downloaded"]
            else f"{model['name']} 还没下（{size_text}）",
            hint="" if model["downloaded"] else "下载在后台跑，可以先去别的页面。下完不用重启。",
            detail_code="onboard.step.model.detail.ready"
            if model["downloaded"]
            else "onboard.step.model.detail.missing",
            # size 是那句「约 1.6 GB」里的读数（字节数），没有字节时参数里就不给这个键——
            # 前端按"有没有 size"决定要不要说大小，而不是拿 0 当"没大小"。
            detail_params={"name": model["name"]}
            if model["downloaded"]
            else (
                {"name": model["name"], "size": model["bytes"]}
                if model["bytes"]
                else {"name": model["name"]}
            ),
            hint_code="" if model["downloaded"] else "onboard.step.model.hint.missing",
            action=None
            if model["downloaded"]
            else {
                "kind": "rpc",
                "method": "transcribe.model.download",
                "params": {"name": model["name"]},
                "label": "开始下载",
            },
        )
    )

    hw = cuda_state(cfg)
    gpu_name = str(hw.get("gpu_name") or "").strip()
    transcribe_cfg = getattr(cfg, "transcribe", None)
    configured_device = str(getattr(transcribe_cfg, "device", "") or "").strip().lower()
    # detail_code / detail_params 是**追加**键，与同一步的 cuda_detail 成品句一一对应：
    # 四支状态四个码，不合并 —— 「已就绪」「没显卡」「CPU 模式」「可安装」是四件
    # 不同的事，前端要用四句不同的话。
    if not hw["has_nvidia"]:
        cuda_status = "ok"
        cuda_detail = "未检测到 NVIDIA 显卡，已默认使用限线程 CPU 转录"
        cuda_detail_code = "onboard.step.cuda.detail.no_nvidia"
        cuda_detail_params: dict[str, Any] = {}
        cuda_hint = ""
        cuda_hint_code = ""
        cuda_action = None
        cuda_secondary = None
    elif hw["cuda_ready"]:
        cuda_status = "ok"
        cuda_detail = f"已检测到 {gpu_name}，CUDA 转录已就绪"
        cuda_detail_code = "onboard.step.cuda.detail.ready"
        if configured_device == "cpu":
            cuda_detail += "（当前配置为 CPU 模式，可随时在设置中开启）"
            cuda_detail_code = "onboard.step.cuda.detail.ready_cpu_mode"
        cuda_detail_params = {"gpu": gpu_name}
        cuda_hint = ""
        cuda_hint_code = ""
        cuda_action = None
        cuda_secondary = None
    else:
        cuda_status = "todo"
        if configured_device == "cpu":
            cuda_detail = "当前使用 CPU 模式，如需加速可随时安装 CUDA"
            cuda_detail_code = "onboard.step.cuda.detail.cpu_mode"
            cuda_detail_params = {"gpu": gpu_name} if gpu_name else {}
        else:
            cuda_detail = f"已检测到 {gpu_name}，尚未安装 CUDA 运行库（约 500–700 MB）"
            cuda_detail_code = "onboard.step.cuda.detail.installable"
            cuda_detail_params = {"gpu": gpu_name}
        cuda_hint = "点一键安装后自动开启 CUDA 转录；也可跳过，直接使用限线程 CPU 转录。"
        cuda_hint_code = "onboard.step.cuda.hint.installable"
        cuda_action = {
            "kind": "rpc",
            "method": "transcribe.cuda.install",
            "label": "一键安装 CUDA",
        }
        cuda_secondary = {
            "kind": "rpc",
            "method": "app.settings.put",
            "params": {"values": {"transcribe": {"device": "cpu"}}},
            "label": "跳过，使用 CPU",
        }
    steps.append(
        _step(
            "cuda",
            "CUDA 转录",
            cuda_status,
            cuda_detail,
            hint=cuda_hint,
            action=cuda_action,
            secondary_action=cuda_secondary,
            detail_code=cuda_detail_code,
            detail_params=cuda_detail_params,
            hint_code=cuda_hint_code,
        )
    )

    bili = bili_state(gateway)
    steps.append(
        _step(
            "bili",
            "B 站登录",
            "ok" if bili["logged_in"] else "missing",
            (f"已登录{'：' + bili['who'] if bili['who'] else ''}")
            if bili["logged_in"]
            else "没有可用的登录态",
            hint=""
            if bili["logged_in"]
            else "未检测到本机登录态；如曾使用旧版工具，可在设置 → 存储中从旧目录导入历史凭据。没登录也能用：把本地视频拖进素材库即可。",
            action=None if bili["logged_in"] else {"kind": "note", "label": "知道了"},
            # who 是登录用户名，可能为空（有登录态但取不到名字）⇒ 那就不给这个键，
            # 前端按"有没有 who"决定是说「已登录」还是「已登录：xxx」。
            detail_code="onboard.step.bili.detail.logged_in"
            if bili["logged_in"]
            else "onboard.step.bili.detail.missing",
            detail_params=({"who": str(bili["who"])} if bili["who"] else {})
            if bili["logged_in"]
            else {},
            hint_code="" if bili["logged_in"] else "onboard.step.bili.hint.missing",
        )
    )

    llm = llm_state(cfg)
    steps.append(
        _step(
            "llm",
            "大模型",
            "ok" if llm["configured"] else "todo",
            f"{llm['model']} · key 已配置" if llm["configured"] else "还没填 API key",
            hint=""
            if llm["configured"]
            else "不填也能用：总结/翻译/切片提示会退回规则兜底，只是质量差一截。",
            detail_code="onboard.step.llm.detail.configured"
            if llm["configured"]
            else "onboard.step.llm.detail.missing",
            detail_params={"model": str(llm["model"])} if llm["configured"] else {},
            hint_code="" if llm["configured"] else "onboard.step.llm.hint.missing",
            action=None
            if llm["configured"]
            else {
                "kind": "route",
                "route": "settings",
                "params": {"section": "llm"},
                "label": "去填写",
            },
        )
    )

    ok_count = sum(1 for item in steps if item["status"] == "ok")
    missing = [item["id"] for item in steps if item["status"] == "missing"]
    # "阻塞"只算"不解决就干不了活"的那几件：窗口起不来、抽不了帧、转不出字。
    # 没登录（还能本地导入）和没配 LLM（还有规则兜底）不阻塞，只提示。
    # Electron 壳下 webview2 那一步不会是 missing（见上面那支），所以这里不必再分支。
    blocking = [step_id for step_id in ("webview2", "ffmpeg", "model") if step_id in missing]
    if not model["downloaded"] and "model" not in blocking:
        blocking.append("model")
    # 按当前界面语言选素材；英文版缺失时 demo_state 会平滑回退到原版，
    # 并把 ``language`` 报成实际选中那份的语种。
    demo = demo_state(getattr(getattr(cfg, "app", None), "language", ""))
    return {
        "steps": steps,
        "ok_count": ok_count,
        "total": len(steps),
        "ready": not blocking,
        "blocking": blocking,
        "missing": missing,
        "done": bool(getattr(getattr(cfg, "ui", None), "onboarded", False)),
        "command_line": command_line,
        # 下面四个是**附加键**（A1 起）：既有键一个都不动，老前端读不读都行。
        # ffmpeg_source 与 steps[ffmpeg].source 同源（同一个 :func:`ffmpeg_source`），
        # 放在顶层是因为向导要在一屏里说清「用的是哪一份」而不必翻 steps。
        "ffmpeg_source": source,
        "model_mirror": str(getattr(getattr(cfg, "transcribe", None), "model_mirror", "") or ""),
        "demo_available": bool(demo["available"]),
        "demo_path": str(demo["path"]),
        # 实际选中那份的语种（``zh`` / ``en``）。英文素材缺失时这里会变成 ``zh``，
        # 界面据此就能说清"本该是英文那份，但包里没有"。
        "demo_language": str(demo.get("language") or "zh"),
        # 首启推荐引擎（Phase 4A）。**纯附加键**，既有六个 step 与全部既有键一个不动。
        # 它不下载任何东西、不改配置：只说「按你的界面语言，下哪个引擎更划算」，
        # 下载仍由用户在模型清单里自己点。
        "recommended_asr": recommended_asr(cfg),
        "platform": f"{sys.platform} / python {sys.version.split()[0]}"
        + ("（打包版）" if getattr(sys, "frozen", False) else "（源码运行）"),
    }
