#!/usr/bin/env python
"""一键发行构建（Phase 2 / S3）：LGPL FFmpeg + 专用零 GPL Sidecar + NSIS/便携 ZIP。

    ./.venv/Scripts/python.exe scripts/build_desktop_release.py --check
    ./.venv/Scripts/python.exe scripts/build_desktop_release.py \
        --ffmpeg-dir "<repo>/build/accept/phase2_s1/lgpl-ffmpeg/ffmpeg-n9.1-.../bin"

## 为什么要有这个脚本

S3 之前，发行包是三条手工命令拼出来的：PyInstaller 出 sidecar、拷进 `desktop/sidecar/`、
再 `npm run package:release`。每一步都能"看起来成功"而结果是错的：

- sidecar 复用上一次的产物 ⇒ 新功能（比如 S2 的 demo 素材）**根本不在包里**，
  而 `--check` 照样返回 `ok: true`（`app.demo.import` 找不到素材时只报 `skipped_reason`，不抛）。
- FFmpeg 目录里混进 `ffplay.exe` 或 GPL 版 ⇒ 包体积白涨 140 MB，或者直接违约。
- `av.libs/` 带着 `libx264` / `libx265` 两个 GPL dll 进包 ⇒ 零 GPL 承诺作废，
  而这种文件在一棵 4000 文件的树里肉眼看不见。

所以这个脚本把"检查"和"构建"编成同一条链，每一步的产物都被**下一段的读数**验过才往下走。

## 五段流程

| 段 | 干什么 | 不通过会怎样 |
|---|---|---|
| 1. 前置 | 没有在跑的 VideoWorkbench.exe / VideoWorkbenchSidecar.exe；6 份提示词 + demo 素材在位；PyInstaller 与 desktop/node_modules 在位 | 当场退出，不浪费 5 分钟 |
| 2. FFmpeg | `--ffmpeg-dir` 复用本机 LGPL 目录，或按锁定 URL 下载解压；两条路**汇进同一个** `probe_lgpl_ffmpeg` + `sync_ffmpeg` | 不是 LGPL 就退出 |
| 3. Sidecar | PyInstaller 按 `video_workbench_sidecar.spec` 重建，再同步到 `desktop/sidecar/` | 提示词/demo 字节不符、零 GPL 不过、`--check` 不是 ok 都退出 |
| 4. Electron | `npm run package:release`（或 `package:dir`）出 win-unpacked + NSIS + ZIP | 退出码非 0 就退出 |
| 5. 验收 | 全目录零 GPL 扫描、`SHA256SUMS.txt`、`release-size-report.json` | 有 GPL 命中就退出 |

## 三条刻意的设计

1. **`--skip-sidecar` 不是"跳过检查"**。它只是不重跑 PyInstaller，第三段那些字节比对、
   零 GPL 扫描、`--check` 自检一条都不少。所以拿 S1 的旧产物跑会**红在 demo 素材缺失**上
   —— 这正是我们要的：陈旧产物不许静默通过。
2. **FFmpeg 只同步两个文件**，逐个 copy，不用 `copytree`。`copytree` 会把 `ffplay.exe`
   （141,929,472 B）和整个 BtbN 目录结构一起搬进来，而发行包只需要 `ffmpeg.exe` + `ffprobe.exe`。
3. **判据只有一份**。零 GPL 扫描在 `scripts/gpl_scan.py`，LGPL 执行探针也在那里
   （`probe_lgpl_ffmpeg`），本脚本只 import 不重写。两条路（复用 / 下载）汇进同一个函数，
   所以"下载分支的校验比复用分支松"这种漂移不可能发生。

退出码：0 成功，1 某一段不通过，2 参数/环境错。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request
import zipfile
from pathlib import Path

#: `scripts/` 不是包，所以按同目录 `sys.path.insert` + 普通 import 取判据模块。
#: 与 `check_colors.py` 同一形状；**不要给 scripts/ 加 `__init__.py`**。
sys.path.insert(0, str(Path(__file__).resolve().parent))

from accept_desktop_package import check_sidecar_sherpa, check_sidecar_tokenizers  # noqa: E402
from gpl_scan import probe_lgpl_ffmpeg, scan_for_gpl  # noqa: E402

PROJ = Path(__file__).resolve().parents[1]
PKG = PROJ / "video_workbench"
DESKTOP = PROJ / "desktop"
SIDECAR_SPEC = PROJ / "video_workbench_sidecar.spec"
SIDECAR_DIST = PROJ / "build" / "sidecar-dist"
SIDECAR_WORK = PROJ / "build" / "sidecar-work"
DESKTOP_SIDECAR = DESKTOP / "sidecar"
DESKTOP_FFMPEG = DESKTOP / "ffmpeg"
DESKTOP_EXTRA = DESKTOP / "resources-extra"
RELEASE_DIR = DESKTOP / "release"
WIN_UNPACKED = RELEASE_DIR / "win-unpacked"
ACCEPT_DIR = PROJ / "build" / "accept" / "phase2_s3"
PROBE_JSON = PROJ / "build" / "accept" / "phase2_s1" / "lgpl-ffmpeg-probe.json"
CACHE_DIR = PROJ / "build" / "cache" / "lgpl-ffmpeg"

#: 锁定的 BtbN LGPL FFmpeg 发行元数据（受 Git 跟踪的内置真源，与 THIRD_PARTY_NOTICES.md
#: 及 .github/workflows/build-windows.yml 同步）。`build/` 在 .gitignore 中，干净检出或
#: GitHub Actions 上不存在本地探针文件，因此不能把 PROBE_JSON 当作硬前置。
LOCKED_FFMPEG_RELEASE: dict[str, str] = {
    "asset_filename": "ffmpeg-n9.1-10-g918444b930-win64-lgpl-9.1.zip",
    "download_url": (
        "https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/"
        "autobuild-2026-12-04-12-45/"
        "ffmpeg-n9.1-10-g918444b930-win64-lgpl-9.1.zip"
    ),
    "zip_sha256": "888152c46c2512167b1db36ba21a8cbcfcbec38e66a656d43b5b45aee810082f",
    "ffmpeg_exe_sha256": "347f4d04c3741d8cc01b4c6b7d9881b2ac6fc9897d90f59c18a487df61da4233",
    "ffprobe_exe_sha256": "5010a84a6c51f9eaf44487de7d7292d8f3a4a81b56f6c3ebd4c0f097a01d68db",
}

#: 六份提示词真源 txt 的**逐字**文件名（含全角冒号、末尾句号、`.txt` 前那个空格）。
#: 名字的唯一出处是 `scripts/build_wb.py:PROMPT_TXT_NAMES`——这里**现读**它，
#: 不抄第二份（抄一份就会在两处各自漂移）。
DEMO_MP4 = "demo_intro.mp4"
DEMO_TXT = "demo_intro.txt"
#: 英文演示素材（Phase 2）。名字与 `core/onboard.py` 的 `DEMO_VIDEO_NAME_EN` /
#: `DEMO_NOTE_NAME_EN` 必须逐字一致——两处各写一份就会在"中文版进了包、英文版没进"
#: 这种半成品状态下静默通过。判据见 `verify_sidecar` 的 (b) 段。
DEMO_MP4_EN = "demo_intro_en.mp4"
DEMO_TXT_EN = "demo_intro_en.txt"

#: 发行包里 `resources/sidecar/_internal/` 下必须**不存在**的目录（精确名，不是子串）。
#: 这几个目录整棵都是被剔除的那一侧：PyAV 的 `av` + `av.libs`（GPL 编码器在这里）、
#: pywebview 的 `webview`（含 WebView2Loader）、pythonnet 的 `pythonnet`（含 Python.Runtime）。
#: 用精确目录名而不是 `rglob("*av*")`：后者会把 `save`/`avatar` 这类合法名字一起算进来，
#: 于是"被剔除的类别"这条判据变成靠运气。
FORBIDDEN_INTERNAL_DIRS = ("av", "av.libs", "webview", "pythonnet")

#: MCP 接入壳的文件名。它是 `desktop/resources-extra/` 里唯一被 `extraResources`
#: 挂出去的文件，落点是 `<install>/resources/videoworkbench-mcp.cmd`——**必须与
#: `resources/sidecar/` 同级**，因为脚本正文用 `%~dp0sidecar\VideoWorkbenchSidecar.exe`
#: 定位 exe。名字只写这一处：preflight 查源件、accept 查随包副本，两处共用。
MCP_CMD_NAME = "videoworkbench-mcp.cmd"

#: 文件名 token（二进制扩展名）由 `gpl_scan.scan_for_gpl` 负责，这里不再写第二份。

#: 基线（S1 门禁报告的现读值，见 `build/accept/phase2_s1`）。
#: `release-size-report.json` 逐项对比用；改基线要连出处一起改。
BASELINE = {
    "win_unpacked_bytes": 846_100_000,
    "app_asar_bytes": 73_000_000,
    "resources_sidecar_bytes": 415_900_000,
    "source": "S1 门禁报告（win-unpacked 846.1 MB / app.asar 73.0 MB / sidecar 415.9 MB）",
}


# ============================================================ 小工具


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for block in iter(lambda: fh.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def _tree_bytes(root: Path) -> tuple[int, int]:
    """返回 `(文件数, 总字节)`。目录不存在时 `(0, 0)`。"""
    if not root.is_dir():
        return 0, 0
    count = 0
    total = 0
    for path in root.rglob("*"):
        if path.is_file():
            count += 1
            total += path.stat().st_size
    return count, total


def _mb(value: int) -> float:
    return round(value / 1_000_000, 1)


def _fail(problems: list[str], message: str) -> None:
    problems.append(message)
    print(f"  ✗ {message}", file=sys.stderr)


def _ok(message: str) -> None:
    print(f"  ✓ {message}")


def _read_probe() -> dict:
    if PROBE_JSON.is_file():
        return json.loads(PROBE_JSON.read_text(encoding="utf-8"))
    return {"release": dict(LOCKED_FFMPEG_RELEASE), "source": "builtin"}


def _running_images(names: tuple[str, ...]) -> list[tuple[int, str]]:
    """列出正在跑的、可执行文件名命中 `names` 的进程。

    用 `Get-CimInstance Win32_Process` 而不是 `tasklist`：后者在中文系统上按列宽截断
    命令行，而我们要看的是完整镜像路径。
    """
    script = (
        "Get-CimInstance Win32_Process | "
        "Where-Object { $_.ExecutablePath } | "
        "Select-Object ProcessId,ExecutablePath | ConvertTo-Json -Compress"
    )
    try:
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, subprocess.SubprocessError):
        return []
    raw = (proc.stdout or "").strip()
    if not raw:
        return []
    try:
        rows = json.loads(raw)
    except json.JSONDecodeError:
        return []
    if isinstance(rows, dict):
        rows = [rows]
    hits: list[tuple[int, str]] = []
    wanted = {name.lower() for name in names}
    for row in rows:
        exe = str(row.get("ExecutablePath") or "")
        if Path(exe).name.lower() in wanted:
            hits.append((int(row.get("ProcessId") or 0), exe))
    return hits


def _under_any(path: Path, roots: tuple[Path, ...]) -> bool:
    """`path` 是否落在任一 `roots` 之下（大小写不敏感，Windows 语义）。"""
    try:
        resolved = path.resolve()
    except OSError:
        return False
    for root in roots:
        try:
            resolved.relative_to(root)
        except ValueError:
            continue
        return True
    return False


def _prompt_txt_names() -> tuple[str, ...]:
    """现读 `scripts/build_wb.py` 里的 `PROMPT_TXT_NAMES`（AST，不执行那个脚本）。"""
    import ast

    source = (PROJ / "scripts" / "build_wb.py").read_text(encoding="utf-8")
    for node in ast.parse(source).body:
        if not isinstance(node, ast.Assign):
            continue
        for target in node.targets:
            if isinstance(target, ast.Name) and target.id == "PROMPT_TXT_NAMES":
                return tuple(ast.literal_eval(node.value))
    raise SystemExit(
        "scripts/build_wb.py 里找不到 PROMPT_TXT_NAMES —— 名单换了 owner，请同步本脚本"
    )


# ============================================================ 第 1 段：前置检查


def stage_preflight() -> list[str]:
    """两秒内能查完的东西全查掉，别让人等五分钟拿一句 ModuleNotFoundError。"""
    print("[1/5] 前置检查")
    problems: list[str] = []

    # 只有跑在**本次会写/删的那几棵目录里**的实例才真的会锁文件。
    # 早先写成"看到同名进程就拦"，实测会把 `dist/VideoWorkbench/VideoWorkbench.exe`
    # （pywebview 那条旧入口的产物，与本次写集无关）也当成阻塞，属于假红。
    write_set = (
        SIDECAR_DIST.resolve(),
        DESKTOP_SIDECAR.resolve(),
        DESKTOP_FFMPEG.resolve(),
        RELEASE_DIR.resolve(),
    )
    running = _running_images(("Sublate.exe", "VideoWorkbench.exe", "VideoWorkbenchSidecar.exe"))
    blocking = [(pid, exe) for pid, exe in running if _under_any(Path(exe), write_set)]
    bystanders = [(pid, exe) for pid, exe in running if (pid, exe) not in blocking]
    if blocking:
        for pid, exe in blocking:
            _fail(problems, f"写集里有实例在跑（pid={pid}）：{exe} —— 先关掉，否则文件被占用")
    else:
        _ok("写集（build/sidecar-dist、desktop/{sidecar,ffmpeg,release}）里没有在跑的实例")
    for pid, exe in bystanders:
        print(f"  · 另有同名进程在跑但与写集无关，不阻塞（pid={pid}）：{exe}")

    try:
        import PyInstaller  # noqa: F401

        _ok(f"PyInstaller {PyInstaller.__version__} 可用")
    except ImportError as exc:
        _fail(problems, f"PyInstaller 不可用：{exc}")

    if not SIDECAR_SPEC.is_file():
        _fail(problems, f"缺打包契约：{SIDECAR_SPEC}")
    else:
        _ok(f"打包契约在位：{SIDECAR_SPEC.name}")

    resources = PKG / "resources"
    missing = [name for name in _prompt_txt_names() if not (resources / "prompts" / name).is_file()]
    if missing:
        _fail(problems, f"缺提示词真源：{missing}")
    else:
        _ok(f"6 份提示词真源在位（{len(_prompt_txt_names())} 个）")

    demo = resources / "demo" / DEMO_MP4
    if not demo.is_file():
        _fail(problems, f"缺示例素材：{demo}")
    else:
        _ok(f"示例素材在位：{DEMO_MP4} = {demo.stat().st_size:,} B")

    # 英文演示素材：与中文版一样在**构建前**就查一次。放在前置段而不是只靠第三段
    # 的包内比对，是因为那时已经花了 5 分钟 PyInstaller；缺源件该当场退出。
    demo_en = resources / "demo" / DEMO_MP4_EN
    if not demo_en.is_file():
        _fail(problems, f"缺英文示例素材：{demo_en}")
    else:
        _ok(f"英文示例素材在位：{DEMO_MP4_EN} = {demo_en.stat().st_size:,} B")

    # MCP 接入壳：源件在 desktop/resources-extra/，由 extraResources 挂到
    # <install>/resources/videoworkbench-mcp.cmd。这里查的是**源件**，因为这一步
    # 早于 electron-builder 起跑；随包副本由第 5 段验收按字节核对。
    # 空文件也算缺：.cmd 被清空时 electron-builder 照样能打出一个 0 字节的壳，
    # 装到用户机器上表现为"MCP 入口存在但一点就退"，比缺文件更难查。
    mcp_cmd = DESKTOP_EXTRA / MCP_CMD_NAME
    if not mcp_cmd.is_file():
        _fail(
            problems, f"缺 MCP 接入壳：{mcp_cmd} —— 它在 extraResources 里，缺了安装版没有 MCP 入口"
        )
    elif mcp_cmd.stat().st_size <= 0:
        _fail(problems, f"MCP 接入壳是空文件：{mcp_cmd}")
    else:
        _ok(f"MCP 接入壳在位：resources-extra/{MCP_CMD_NAME} = {mcp_cmd.stat().st_size:,} B")

    builder = DESKTOP / "node_modules" / ".bin" / "electron-builder.cmd"
    if not builder.is_file():
        _fail(problems, f"缺 electron-builder：{builder} —— 先在 desktop/ 跑 npm ci")
    else:
        _ok("electron-builder 在位")

    probe = _read_probe()
    release = probe.get("release", {})
    required_keys = (
        "asset_filename",
        "download_url",
        "zip_sha256",
        "ffmpeg_exe_sha256",
        "ffprobe_exe_sha256",
    )
    missing_keys = [k for k in required_keys if not str(release.get(k) or "").strip()]
    if missing_keys:
        _fail(problems, f"LGPL FFmpeg 锁定元数据缺字段：{missing_keys}")
    else:
        src_label = "本地探针" if PROBE_JSON.is_file() else "内置锁定元数据"
        _ok(
            f"LGPL 锁定元数据在位（{src_label}）：{release.get('asset_filename')} "
            f"zip_sha256={str(release.get('zip_sha256'))[:12]}…"
        )
    return problems


# ============================================================ 第 2 段：LGPL FFmpeg


def _download_zip(probe: dict, problems: list[str]) -> Path | None:
    """按锁定 URL 下载 ZIP，逐字核 SHA256，解压到 `build/cache/lgpl-ffmpeg/`。

    CI 上跑这条；本机通常用 `--ffmpeg-dir` 复用已有缓存（省 170 MB 下载）。
    """
    release = probe["release"]
    url = release["download_url"]
    want = release["zip_sha256"].lower()
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    zip_path = CACHE_DIR / release["asset_filename"]

    if zip_path.is_file() and _sha256(zip_path) == want:
        _ok(f"缓存里的 ZIP 已经对上 SHA256：{zip_path.name}")
    else:
        print(f"  下载 {url}")
        # 只有环境里真给了代理才挂代理：写死一个本机端口当兜底，在没有那个代理的
        # 机器上（CI、别人电脑）会把本该直连的下载全打进一个没人在听的端口，
        # 表现为"下载失败"。urllib 自己会读 HTTP_PROXY/HTTPS_PROXY，所以没设变量
        # 时直接 build_opener() 走直连，不额外构造 ProxyHandler。
        proxy = (os.environ.get("HTTPS_PROXY") or os.environ.get("HTTP_PROXY") or "").strip()
        if proxy:
            handler = urllib.request.ProxyHandler({"http": proxy, "https": proxy})
            opener = urllib.request.build_opener(handler)
        else:
            opener = urllib.request.build_opener()
        try:
            with opener.open(url, timeout=300) as response, open(zip_path, "wb") as fh:
                shutil.copyfileobj(response, fh)
        except OSError as exc:
            _fail(problems, f"下载失败：{exc}")
            return None
        got = _sha256(zip_path)
        if got != want:
            _fail(problems, f"ZIP SHA256 不符：期望 {want} 实得 {got}")
            return None
        _ok(f"下载完成并核过 SHA256：{zip_path.name} = {zip_path.stat().st_size:,} B")

    extract_root = CACHE_DIR / "extracted"
    bin_dir = _find_bin_dir(extract_root)
    if bin_dir is None:
        print(f"  解压到 {extract_root}")
        with zipfile.ZipFile(zip_path) as archive:
            archive.extractall(extract_root)
        bin_dir = _find_bin_dir(extract_root)
    if bin_dir is None:
        _fail(problems, f"解压后找不到 ffmpeg.exe：{extract_root}")
        return None
    _ok(f"解压目录就绪：{bin_dir}")
    return bin_dir


def _find_bin_dir(root: Path) -> Path | None:
    if not root.is_dir():
        return None
    for candidate in root.rglob("ffmpeg.exe"):
        if candidate.parent.name.lower() == "bin":
            return candidate.parent
    return None


def sync_ffmpeg(source_bin: Path, probe: dict, problems: list[str]) -> None:
    """把 LGPL 的 `ffmpeg.exe` + `ffprobe.exe` 逐个复制到 `desktop/ffmpeg/bin/`。

    **逐个 copy，不用 `copytree`**：BtbN 的目录里还有 `ffplay.exe`（141,929,472 B）
    以及 LICENSE 等一堆东西，`copytree` 会把它们一起搬进发行包。
    `--ffmpeg-dir` 复用分支与下载分支都调这一个函数，所以两条路不会漂移。
    """
    release = probe["release"]
    expected = {
        "ffmpeg.exe": release["ffmpeg_exe_sha256"].lower(),
        "ffprobe.exe": release["ffprobe_exe_sha256"].lower(),
    }

    target = DESKTOP_FFMPEG / "bin"
    if target.exists():
        shutil.rmtree(target)
    target.mkdir(parents=True)

    for name, want in expected.items():
        src = source_bin / name
        if not src.is_file():
            _fail(problems, f"源目录缺 {name}：{src}")
            return
        got = _sha256(src)
        if got != want:
            _fail(problems, f"{name} 的 SHA256 不符：期望 {want} 实得 {got}")
            return
        shutil.copy2(src, target / name)
        copied = _sha256(target / name)
        if copied != want:
            _fail(problems, f"{name} 复制后 SHA256 不符：期望 {want} 实得 {copied}")
            return
        _ok(f"{name} 已同步（{src.stat().st_size:,} B，SHA256 {want[:12]}…）")

    # 恰好两个文件：多一个（ffplay.exe / LICENSE）就说明有人改成了 copytree。
    present = sorted(p.name for p in target.iterdir() if p.is_file())
    if present != ["ffmpeg.exe", "ffprobe.exe"]:
        _fail(problems, f"{target} 里应恰好有 ffmpeg.exe + ffprobe.exe，实得 {present}")
    else:
        _ok(f"{target.name}/ 恰好两个文件：{present}")


def stage_ffmpeg(ffmpeg_dir: Path | None) -> list[str]:
    print("[2/5] 准备 LGPL FFmpeg")
    problems: list[str] = []
    probe = _read_probe()

    if ffmpeg_dir is not None:
        source = Path(ffmpeg_dir).resolve()
        if not (source / "ffmpeg.exe").is_file():
            _fail(problems, f"--ffmpeg-dir 里没有 ffmpeg.exe：{source}")
            return problems
        _ok(f"复用本机目录：{source}")
    else:
        found = _download_zip(probe, problems)
        if found is None:
            return problems
        source = found

    # 两条路汇进同一个执行探针 + 同一个同步实现。
    verdict = probe_lgpl_ffmpeg(source / "ffmpeg.exe")
    if verdict.ok:
        _ok(f"LGPL 执行探针通过：{verdict.detail}")
    else:
        _fail(problems, f"LGPL 执行探针不过：{verdict.detail}")
        return problems

    sync_ffmpeg(source, probe, problems)

    # 同步后再核一次：防"源目录对、复制错了"。
    after = probe_lgpl_ffmpeg(DESKTOP_FFMPEG / "bin" / "ffmpeg.exe")
    if after.ok:
        _ok("同步后的 desktop/ffmpeg/bin/ffmpeg.exe 仍是 LGPL")
    else:
        _fail(problems, f"同步后的 ffmpeg 探针不过：{after.detail}")
    return problems


# ============================================================ 第 3 段：Sidecar


def build_sidecar(problems: list[str]) -> bool:
    """按 `video_workbench_sidecar.spec` 重建，产物落 `build/sidecar-dist/VideoWorkbenchSidecar`。"""
    for path in (SIDECAR_DIST, SIDECAR_WORK):
        if path.exists():
            shutil.rmtree(path)
    cmd = [
        sys.executable,
        "-m",
        "PyInstaller",
        str(SIDECAR_SPEC),
        "--noconfirm",
        "--distpath",
        str(SIDECAR_DIST),
        "--workpath",
        str(SIDECAR_WORK),
    ]
    started = time.time()
    rc = subprocess.call(cmd, cwd=str(PROJ))
    elapsed = time.time() - started
    print(f"  PyInstaller 退出码 {rc}，耗时 {elapsed:.1f}s")
    if rc != 0:
        _fail(problems, f"PyInstaller 失败（rc={rc}）")
        return False
    built = SIDECAR_DIST / "VideoWorkbenchSidecar"
    if not (built / "VideoWorkbenchSidecar.exe").is_file():
        _fail(problems, f"PyInstaller 说成功但产物不在：{built}")
        return False
    _ok(f"产物就绪：{built}")
    return True


def sync_sidecar(problems: list[str]) -> None:
    """整目录替换 `desktop/sidecar/`，然后逐项验。"""
    built = SIDECAR_DIST / "VideoWorkbenchSidecar"
    if DESKTOP_SIDECAR.exists():
        shutil.rmtree(DESKTOP_SIDECAR)
    shutil.copytree(built, DESKTOP_SIDECAR)
    _ok(f"已同步到 {DESKTOP_SIDECAR}")


def verify_sidecar(problems: list[str], sidecar_dir: Path | None = None) -> None:
    """同步之后的全部判据：字节、零 GPL、`--check`、`--ytdlp`、demo 素材。

    `sidecar_dir` 默认仍是构建中间目录 `desktop/sidecar/`，构建链自己调用时零变动。
    验收链要判的是**真正出货的那一份** `resources/sidecar/`：跨环境复验时
    `desktop/sidecar/` 可能带着沙箱的完整性级别（Low IL）而跑不起来，
    拿它当判据会把「环境限制」误报成「产品坏了」。
    """
    sidecar_root = DESKTOP_SIDECAR if sidecar_dir is None else sidecar_dir
    internal_resources = sidecar_root / "_internal" / "video_workbench" / "resources"

    # (a) 六份提示词逐字节一致。
    mismatched: list[str] = []
    for name in _prompt_txt_names():
        src = PKG / "resources" / "prompts" / name
        dst = internal_resources / "prompts" / name
        if not dst.is_file():
            mismatched.append(f"{name}（缺）")
        elif _sha256(src) != _sha256(dst):
            mismatched.append(f"{name}（字节不符）")
    if mismatched:
        _fail(problems, f"包内提示词与真源不一致：{mismatched}")
    else:
        _ok(f"包内 {len(_prompt_txt_names())} 份提示词与真源逐字节一致")

    # (b) demo 素材。S1 的旧产物没有 demo（demo 是 S2 才加的），所以这条能直接抓陈旧产物。
    demo_src = PKG / "resources" / "demo" / DEMO_MP4
    demo_dst = internal_resources / "demo" / DEMO_MP4
    if not demo_dst.is_file():
        _fail(
            problems,
            f"包内缺示例素材：{demo_dst} —— 多半是复用了 S2 之前的旧产物（demo 是 S2 才加的）",
        )
    elif _sha256(demo_src) != _sha256(demo_dst):
        _fail(problems, f"包内示例素材与真源字节不符：{demo_dst}")
    else:
        _ok(f"包内示例素材：{DEMO_MP4} = {demo_dst.stat().st_size:,} B（与真源一致）")

    # (b2) 英文演示素材（Phase 2）。与中文版逐字同形，单独判一遍而不是循环：
    #      少的是英文那一条时，报错文案要能直接点名它，不能只说"某份素材缺了"。
    demo_en_src = PKG / "resources" / "demo" / DEMO_MP4_EN
    demo_en_dst = internal_resources / "demo" / DEMO_MP4_EN
    if not demo_en_dst.is_file():
        _fail(
            problems,
            f"包内缺英文示例素材：{demo_en_dst} —— 多半是复用了 Phase 2 之前的旧产物",
        )
    elif _sha256(demo_en_src) != _sha256(demo_en_dst):
        _fail(problems, f"包内英文示例素材与真源字节不符：{demo_en_dst}")
    else:
        _ok(f"包内英文示例素材：{DEMO_MP4_EN} = {demo_en_dst.stat().st_size:,} B（与真源一致）")

    # (b3) sherpa-onnx 原生模块。判据**复用** scripts/accept_desktop_package.py 的
    #      check_sidecar_sherpa —— 单一真源，这里不许再写一份 glob。
    #      为什么要在这里也判一遍：阶段 3 是本地构建时唯一会看 sidecar 内容的地方，
    #      只接在「验收脚本」上等于把这道门留在发布之后；本地 --check 一路绿，
    #      装到用户机上选 parakeet 才 0xC0000005。
    sherpa_ok, sherpa_note = check_sidecar_sherpa(sidecar_root)
    if sherpa_ok:
        _ok(f"sidecar sherpa-onnx：{sherpa_note}")
    else:
        _fail(problems, f"sidecar 缺 sherpa-onnx 原生模块：{sherpa_note}")

    # (b4) tokenizers 的 Rust 扩展。同样**复用** accept_desktop_package 的判据，
    #      这里不写第二份 glob。靠它的是 Qwen3 伴生对齐器（qwen3_aligner.py）与
    #      faster-whisper；空壳目录时 import 照样成功，只有真跑才炸 —— 和 (b3) 同族，
    #      必须在本地 --check 拦。（Whisper-tiny LID 走 sherpa_onnx，不在这条链上。）
    tok_ok, tok_note = check_sidecar_tokenizers(sidecar_root)
    if tok_ok:
        _ok(f"sidecar tokenizers：{tok_note}")
    else:
        _fail(problems, f"sidecar 缺 tokenizers 原生扩展：{tok_note}")

    # (c) 零 GPL 扫描（判据只在 gpl_scan.py）。
    findings = scan_for_gpl(sidecar_root)
    if findings:
        kinds: dict[str, int] = {}
        for finding in findings:
            kinds[finding.kind] = kinds.get(finding.kind, 0) + 1
        _fail(problems, f"sidecar 有 {len(findings)} 条 GPL 命中：{kinds}")
        for finding in findings[:10]:
            print(f"      {finding}", file=sys.stderr)
    else:
        _ok(f"sidecar 零 GPL 命中（{_tree_bytes(sidecar_root)[0]} 个文件）")

    # (d) 被剔除的那几个目录必须真的不在（精确目录名，不做子串匹配）。
    internal = sidecar_root / "_internal"
    present_dirs = [name for name in FORBIDDEN_INTERNAL_DIRS if (internal / name).exists()]
    if present_dirs:
        _fail(problems, f"包内仍有被剔除的目录：{present_dirs}（都在 _internal/ 下）")
    else:
        _ok(f"_internal/ 下被剔除的目录全部不在：{list(FORBIDDEN_INTERNAL_DIRS)}")

    # (e) 真跑 `--check`。**必须喂隔离配置**。
    #
    # 不给 `--config` 时它会去写用户真实的 `~/.video-workbench/`（建库、建 logs/、
    # 落 DB 备份）——构建脚本碰用户真实数据目录既违反隔离原则，也会被真实目录的
    # 文件锁 / 受控文件夹访问弄成假红：S3 实测现场是 `PermissionError: wb-20261206.log`
    # + 退出码 1，而 windowed exe 没有 stdout，看上去就像"打包坏了"。
    #
    # 隔离根放 `build/` 下、不用系统临时区：本机实测冻结态 exe 在 `%TEMP%` /
    # `%APPDATA%` / `%LOCALAPPDATA%` / 桌面 下建 `logs/` 一律 `WinError 5`，
    # 只有仓内可写。`build/` 本来就整棵 gitignore，跑完即删，与用户目录零交集。
    exe = sidecar_root / "VideoWorkbenchSidecar.exe"
    env = dict(os.environ)
    env.pop("ELECTRON_RUN_AS_NODE", None)
    check_root = PROJ / "build" / "sidecar-check"
    check_artifacts = _check_artifacts(exe)
    try:
        shutil.rmtree(check_root, ignore_errors=True)
        check_root.mkdir(parents=True, exist_ok=True)
        check_cfg = _write_check_config(check_root)
        for stale in check_artifacts:
            stale.unlink(missing_ok=True)
        try:
            proc = subprocess.run(
                [str(exe), "--check", "--config", str(check_cfg)],
                capture_output=True,
                timeout=300,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                env=env,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            _fail(problems, f"跑不起来 --check：{exc}")
            return
        payload_text = _sidecar_json(exe, "wb-check.json", proc)
    finally:
        # 自检产物不许留在包里：`desktop/sidecar/` 会被整棵复制进
        # `resources/sidecar/`，残留的 json / log 会跟着发行包一起出去。
        # 判 `resources/sidecar/` 时落点就在出货目录里，更要不留痕。
        for stale in check_artifacts:
            stale.unlink(missing_ok=True)
        shutil.rmtree(check_root, ignore_errors=True)
    if proc.returncode != 0:
        # 把载荷带进报错：只说"退出码 1"等于把唯一线索扔掉（S3 就是这么排查的）。
        _fail(problems, f"--check 退出码 {proc.returncode}（载荷：{payload_text[:300]}）")
        return
    try:
        payload = json.loads(payload_text)
    except json.JSONDecodeError:
        _fail(problems, f"--check 输出的不是 JSON：{payload_text[:200]!r}")
        return
    if payload.get("ok") is not True:
        _fail(problems, f"--check 没返回 ok=true：{payload_text[:200]}")
    else:
        _ok(
            f"--check ok=true（version={payload.get('version')}，rpc={len(payload.get('rpc') or [])} 条）"
        )

    # (f) 真跑 `--ytdlp --version`：这条验的是 windowed exe 下子进程 stdout 还通。
    try:
        proc = subprocess.run(
            [str(exe), "--ytdlp", "--version"],
            capture_output=True,
            timeout=180,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            env=env,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        _fail(problems, f"跑不起来 --ytdlp：{exc}")
        return
    if proc.returncode != 0:
        _fail(problems, f"--ytdlp --version 退出码 {proc.returncode}")
    else:
        line = (proc.stdout or b"").decode("utf-8", "replace").strip().splitlines()
        _ok(f"--ytdlp --version 退出码 0（{line[-1] if line else '无输出'}）")


def _write_check_config(root: Path) -> Path:
    """给 `--check` 造一份隔离配置，所有可写路径都落在 `root` 里。

    必须把 `storage` 的每一项都显式指过来。`config.py` 的"显式 --config 隔离"
    只兜 `db_path` / `key_path` / `cache_root` 三项，`media_root` / `models_root` /
    `ffmpeg_dir` 仍取默认值 `%APPDATA%/VideoWorkbench/*` —— 只写一半，自检照样
    会去碰用户真实目录。这里全部钉死，跑完整个 `root` 删掉。
    """
    payload = {
        "schema_version": 1,
        "storage": {
            "db_path": str(root / "wb.db"),
            "key_path": str(root / "key.bin"),
            "media_root": str(root / "media"),
            "cache_root": str(root / "cache"),
            "models_root": str(root / "models"),
            "ffmpeg_dir": str(root / "bin"),
            "export_dir": str(root / "export"),
        },
    }
    path = root / "workbench.json"
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    return path


def _check_artifacts(exe: Path) -> tuple[Path, ...]:
    """`--check` 会在 exe 旁边落的残留文件（`_emit_json` 与 `_ensure_streams` 的落点）。"""
    return (exe.parent / "wb-check.json", exe.parent / "video-workbench.log")


def _sidecar_json(exe: Path, filename: str, proc: subprocess.CompletedProcess) -> str:
    """冻结态 `console=False` 没有 stdout，结果落成 exe 旁边的 json。"""
    stdout = (proc.stdout or b"").decode("utf-8", "replace").strip()
    if stdout:
        return stdout
    for candidate in (exe.parent / filename, Path.cwd() / filename):
        if candidate.is_file():
            return candidate.read_text(encoding="utf-8")
    return ""


def stage_sidecar(skip: bool) -> list[str]:
    print("[3/5] 构建并校验 Sidecar")
    problems: list[str] = []
    if skip:
        print("  --skip-sidecar：不重跑 PyInstaller，但下面的字节/零 GPL/自检一条都不少")
        if not (DESKTOP_SIDECAR / "VideoWorkbenchSidecar.exe").is_file():
            _fail(problems, f"--skip-sidecar 但产物不在：{DESKTOP_SIDECAR}")
            return problems
    else:
        if not build_sidecar(problems):
            return problems
        sync_sidecar(problems)
    verify_sidecar(problems)
    return problems


# ============================================================ 第 4 段：Electron


def stage_electron(dir_only: bool) -> list[str]:
    print("[4/5] electron-builder")
    problems: list[str] = []
    script = "package:dir" if dir_only else "package:release"
    env = dict(os.environ)
    env.pop("ELECTRON_RUN_AS_NODE", None)
    started = time.time()
    rc = subprocess.call(
        ["npm.cmd", "run", script],
        cwd=str(DESKTOP),
        env=env,
        shell=False,
    )
    print(f"  npm run {script} 退出码 {rc}，耗时 {time.time() - started:.1f}s")
    if rc != 0:
        _fail(problems, f"npm run {script} 失败（rc={rc}）")
        return problems
    if not (WIN_UNPACKED / "Sublate.exe").is_file():
        _fail(problems, f"没有 win-unpacked 产物：{WIN_UNPACKED}")
    else:
        _ok(f"win-unpacked 就绪：{WIN_UNPACKED}")
    return problems


# ============================================================ 第 5 段：验收与报告


def _size_block() -> dict:
    unpacked_count, unpacked_bytes = _tree_bytes(WIN_UNPACKED)
    sidecar_count, sidecar_bytes = _tree_bytes(WIN_UNPACKED / "resources" / "sidecar")
    ffmpeg_count, ffmpeg_bytes = _tree_bytes(WIN_UNPACKED / "resources" / "ffmpeg")
    # electron-builder 把语言包落在 win-unpacked/locales/（与 resources/ 同级），
    # 不是 resources/locales。指错落点会恒得 (0, 0)，读起来像"瘦身成功"，实际是没量到
    # —— 这里连同 paks 名单一起进报告，让"量到了 0 个"和"量错了地方"在读数上分得开。
    locale_dir = WIN_UNPACKED / "locales"
    locale_count, locale_bytes = _tree_bytes(locale_dir)
    locale_paks = sorted(p.name for p in locale_dir.glob("*.pak")) if locale_dir.is_dir() else []
    asar = WIN_UNPACKED / "resources" / "app.asar"
    asar_bytes = asar.stat().st_size if asar.is_file() else 0

    installers = sorted(RELEASE_DIR.glob("Sublate-Setup-*.exe"))
    zips = sorted(RELEASE_DIR.glob("Sublate-*-portable.zip"))
    nsis = installers[-1] if installers else None
    portable = zips[-1] if zips else None

    return {
        "win_unpacked": {
            "files": unpacked_count,
            "bytes": unpacked_bytes,
            "mb": _mb(unpacked_bytes),
        },
        "app_asar": {"bytes": asar_bytes, "mb": _mb(asar_bytes)},
        "resources_sidecar": {
            "files": sidecar_count,
            "bytes": sidecar_bytes,
            "mb": _mb(sidecar_bytes),
        },
        "resources_ffmpeg": {
            "files": ffmpeg_count,
            "bytes": ffmpeg_bytes,
            "mb": _mb(ffmpeg_bytes),
        },
        "locales": {
            "files": locale_count,
            "bytes": locale_bytes,
            "mb": _mb(locale_bytes),
            "paks": locale_paks,
        },
        "nsis": (
            {"name": nsis.name, "bytes": nsis.stat().st_size, "mb": _mb(nsis.stat().st_size)}
            if nsis
            else None
        ),
        "portable_zip": (
            {
                "name": portable.name,
                "bytes": portable.stat().st_size,
                "mb": _mb(portable.stat().st_size),
            }
            if portable
            else None
        ),
    }


def _delta(current: int, baseline: int) -> dict:
    return {
        "baseline_bytes": baseline,
        "current_bytes": current,
        "delta_bytes": current - baseline,
        "delta_mb": _mb(current - baseline),
        "ratio": round(current / baseline, 3) if baseline else None,
    }


def write_sha256sums() -> Path | None:
    """给发行产物写 `SHA256SUMS.txt`（NSIS + 便携 ZIP）。"""
    targets: list[Path] = []
    targets += sorted(RELEASE_DIR.glob("Sublate-Setup-*.exe"))
    targets += sorted(RELEASE_DIR.glob("Sublate-*-portable.zip"))
    if not targets:
        return None
    lines = [f"{_sha256(path)}  {path.name}" for path in targets]
    out = RELEASE_DIR / "SHA256SUMS.txt"
    out.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
    return out


def stage_accept(dir_only: bool) -> list[str]:
    print("[5/5] 验收：零 GPL 全扫 + 体积报告")
    problems: list[str] = []

    scan_roots = [DESKTOP_FFMPEG, DESKTOP_SIDECAR]
    if WIN_UNPACKED.is_dir():
        scan_roots.append(WIN_UNPACKED)
    total_scanned = 0
    all_findings = []
    for root in scan_roots:
        if not root.is_dir():
            _fail(problems, f"扫描落点不存在：{root}")
            continue
        total_scanned += _tree_bytes(root)[0]
        all_findings.extend(scan_for_gpl(root))
    if all_findings:
        _fail(problems, f"发行面有 {len(all_findings)} 条 GPL 命中")
        for finding in all_findings[:10]:
            print(f"      {finding}", file=sys.stderr)
    else:
        _ok(f"发行面零 GPL 命中（{total_scanned} 个文件 / {len(scan_roots)} 个落点）")

    sizes = _size_block()
    baseline_compare = {
        "win_unpacked": _delta(sizes["win_unpacked"]["bytes"], BASELINE["win_unpacked_bytes"]),
        "app_asar": _delta(sizes["app_asar"]["bytes"], BASELINE["app_asar_bytes"]),
        "resources_sidecar": _delta(
            sizes["resources_sidecar"]["bytes"], BASELINE["resources_sidecar_bytes"]
        ),
    }
    _ok(
        "体积分项（MB）："
        f"win-unpacked={sizes['win_unpacked']['mb']} "
        f"asar={sizes['app_asar']['mb']} "
        f"sidecar={sizes['resources_sidecar']['mb']} "
        f"ffmpeg={sizes['resources_ffmpeg']['mb']} "
        f"locales={sizes['locales']['mb']}（{len(sizes['locales']['paks'])} 个 pak）"
    )

    # locales 是 S3 的瘦身项之一，必须在这里断一次，不能只印个数字。
    # 写成"恰好两份且名字对"，是因为 electronLanguages 写错时这里是 55 份 / 51 MB，
    # 而"0 份"只可能是量错了落点 —— 两种坏形状都不许混过去。
    if sizes["locales"]["paks"] != ["en-US.pak", "zh-CN.pak"]:
        _fail(
            problems,
            "win-unpacked/locales 应恰好是 ['en-US.pak', 'zh-CN.pak']，"
            f"实得 {sizes['locales']['paks']}（0 份多半是落点写错，不是真瘦身）",
        )
    else:
        _ok(f"locales 只剩中英两份（{sizes['locales']['bytes']:,} B）")

    # MCP 接入壳必须真的被挂进包，而且与源件逐字节一致。
    # 判的是 win-unpacked 里那一份，不是 desktop/resources-extra/ 的源件：
    # 源件在不在是第 1 段 preflight 的事，这里要回答的是"装到用户机器上的是不是它"。
    # 只比存在不比字节，会让"改了源件忘了重打"混过去 —— 那种包里的壳还指着旧路径，
    # 用户拿到的 MCP 入口点了报找不到 exe。
    src_cmd = DESKTOP_EXTRA / MCP_CMD_NAME
    dst_cmd = WIN_UNPACKED / "resources" / MCP_CMD_NAME
    if not dst_cmd.is_file():
        _fail(
            problems,
            f"win-unpacked/resources 里没有 {MCP_CMD_NAME} —— extraResources 那一行没生效，"
            "安装版不会有 MCP 入口",
        )
    elif not src_cmd.is_file():
        _fail(problems, f"源件不在了，无法核对随包副本：{src_cmd}")
    elif _sha256(src_cmd) != _sha256(dst_cmd):
        _fail(
            problems,
            f"随包 {MCP_CMD_NAME} 与 desktop/resources-extra/ 那份字节不同 "
            f"（包 {dst_cmd.stat().st_size:,} B / 源 {src_cmd.stat().st_size:,} B）—— "
            "改了源件要重打 electron-builder",
        )
    else:
        _ok(f"随包 MCP 接入壳与源件逐字节一致（{dst_cmd.stat().st_size:,} B）")

    sha_file = write_sha256sums()
    if sha_file is None:
        if not dir_only:
            _fail(problems, "没有 NSIS / 便携 ZIP 产物，无法写 SHA256SUMS.txt")
    else:
        _ok(
            f"SHA256SUMS.txt 已写：{sha_file.name}（{len(sha_file.read_text('utf-8').splitlines())} 行）"
        )

    ACCEPT_DIR.mkdir(parents=True, exist_ok=True)
    report = {
        "slice": "phase2_s3",
        "generated_by": "scripts/build_desktop_release.py",
        "dir_only": dir_only,
        "sizes": sizes,
        "baseline": BASELINE,
        "baseline_compare": baseline_compare,
        "gpl_scan": {
            "roots": [str(root.relative_to(PROJ)) for root in scan_roots],
            "files_scanned": total_scanned,
            "findings": len(all_findings),
            "verdict": "PASS" if not all_findings else "FAIL",
        },
        "sha256sums": sha_file.name if sha_file else None,
        "notes": [
            "S3 的目标是零 GPL + 自带 FFmpeg，不是变小：win-unpacked 总量会因为新增"
            " resources/ffmpeg（约 276 MB）而不降反升。分项才是瘦身证据。",
            "asar / locales / sidecar 三项才是 S3 的瘦身读数；locales 的落点是"
            " win-unpacked/locales（不是 resources/locales），报告里连 paks 名单一起给。",
        ],
    }
    out = ACCEPT_DIR / "release-size-report.json"
    out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    _ok(f"体积报告已写：{out}")
    return problems


# ============================================================ 入口


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="VideoWorkbench S3 一键发行构建")
    parser.add_argument("--check", action="store_true", help="只跑前置检查，不构建")
    parser.add_argument(
        "--ffmpeg-dir",
        default=None,
        help="复用本机已有的 LGPL FFmpeg bin 目录；不给就按锁定 URL 下载",
    )
    parser.add_argument(
        "--skip-sidecar",
        action="store_true",
        help="不重跑 PyInstaller（仍执行字节比对 / 零 GPL 扫描 / --check 自检）",
    )
    parser.add_argument(
        "--dir-only", action="store_true", help="只出 win-unpacked，不出 NSIS / ZIP"
    )
    args = parser.parse_args(argv)

    started = time.time()
    print(f"仓库：{PROJ}")
    problems = stage_preflight()
    if args.check:
        _summary(problems, started, "前置检查")
        return 0 if not problems else 1

    if problems:
        _summary(problems, started, "前置检查")
        return 1

    problems = stage_ffmpeg(Path(args.ffmpeg_dir) if args.ffmpeg_dir else None)
    if problems:
        _summary(problems, started, "FFmpeg")
        return 1

    problems = stage_sidecar(args.skip_sidecar)
    if problems:
        _summary(problems, started, "Sidecar")
        return 1

    problems = stage_electron(args.dir_only)
    if problems:
        _summary(problems, started, "electron-builder")
        return 1

    problems = stage_accept(args.dir_only)
    _summary(problems, started, "验收")
    return 0 if not problems else 1


def _summary(problems: list[str], started: float, stage: str) -> None:
    elapsed = time.time() - started
    if problems:
        print(f"\n[{stage}] 不通过：{len(problems)} 条（耗时 {elapsed:.1f}s）", file=sys.stderr)
        for problem in problems:
            print(f"  - {problem}", file=sys.stderr)
    else:
        print(f"\n[{stage}] 全部通过（耗时 {elapsed:.1f}s）")


if __name__ == "__main__":
    raise SystemExit(main())
