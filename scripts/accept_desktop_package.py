r"""桌面双轨打包验收：把「打包产物真能跑完整闭环」变成一条可复跑的命令。

    .venv/Scripts/python.exe scripts/accept_desktop_package.py
    .venv/Scripts/python.exe scripts/accept_desktop_package.py --no-build

做七类检查（任何一条 FAIL 就 rc=1）：

1. 打包配置冻结面：appId / productName / asar / files 覆盖 dist、dist-electron、
   assets/fonts/licenses（woff2 不再进 asar）、!node_modules/**、
   !dist-electron/electron/smoke-runner.js；extraResources 挂 sidecar / ffmpeg /
   THIRD_PARTY_NOTICES.md / LICENSE / SECURITY.md；electronLanguages 只留
   zh-CN + en-US；Windows nsis + zip + dir 三目标；package.json 的
   package:dir / package:nsis / package:release 三个入口都先过 strip 单点；
2. 真跑 npm run package:dir（内部先 build → strip:smoke-runner → electron-builder
   --win --dir），检查退出码与 desktop/release/win-unpacked/VideoWorkbench.exe
   产物清单（app.asar 内容用 @electron/asar 列，job-object.ps1 必须在
   asarUnpack 里；node_modules 与 assets/fonts/*.woff2 必须零命中，
   dist/assets 下那 5 份带 hash 的 woff2 必须还在）；
3. 用隔离配置拉起打包态 VideoWorkbench.exe --package-probe：真窗、真 preload、
   真 RPC app.info + app.desktop_prefs.get/put 往返、真 wb-media:// 206 Range
   与越权 403；四个安全开关从 webContents 实际取值；
4. ★ 打包态 app.demo.import 端到端闭环（kickoff 第 130-135 行必测项）：
   imported===1 / name==="demo_intro" / project_id 非空 / path 落在隔离
   media_root 且不在只读 resources/ 下 / 落盘字节与源一致 / library.get 项目在册
   且含 kind==="source" 资产 / 重复调用幂等（project_id 相同且 imported 归零）/
   导入后的 path 走 wb-media:// 得 206；
5. ★ 打包态 onboard 状态（kickoff 第 145 行）：sidecarMode==="packaged-sidecar"、
   app.onboard 的 ffmpeg_source==="bundled" 且 demo_available===true、
   llm.local.probe 正常返回（只断结构合法，隔离配置下没有本地模型）；
6. 运行期间采样本进程树，断言零新增 TCP LISTENING；退出后断言 sidecar 与
   Job Object helper 无孤儿；
7. 六份真实用户配置/数据文件的 sha256 前后逐字相同（隔离配置只写临时区；
   旧文件允许 ABSENT，绝不假设 .video-workbench/config.yaml 必须存在）。

``--no-build`` 只跳过第 2 步的 npm run package:dir，复用现有
desktop/release/win-unpacked。CI 里 package 与 accept 分两步跑时用它，免得同一份
产物打两遍（每遍数分钟）。跳过后产物清单与 asar 那几条照旧全跑，不因为跳过构建
就少判据——构建是否新鲜由调用方负责，本脚本只如实记一条「已跳过」。

读数落系统临时区（wb-desktop-accept.json），不进仓库；打包产物本来就由
desktop/.gitignore 的 release/ 与 dist* 挡在版本库外。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
DESKTOP = REPO / "desktop"
OUT = Path(tempfile.gettempdir()).resolve() / "wb-desktop-accept.json"
UNPACKED = DESKTOP / "release" / "win-unpacked"
EXE = UNPACKED / "Sublate.exe"

# 六份真实用户配置/数据文件：验收前后必须逐字相同。顺序固定，报告里按这个顺序列出。
# sha256() 对不存在的文件返回 "ABSENT"：旧文件可能从未建过，.video-workbench/config.yaml
# 尤其不能假设存在；新增的 workbench.json/wb.db/key.bin 是单文件配置的落点，同样容错。
CONFIG_FILES = (
    Path.home() / ".bili-scribe" / "config.yaml",
    Path.home() / ".bili-scribe" / "workbench.json",
    Path.home() / ".video-workbench" / "config.yaml",
    Path.home() / ".video-workbench" / "workbench.json",
    Path.home() / ".video-workbench" / "wb.db",
    Path.home() / ".video-workbench" / "key.bin",
)

EXPECTED_APP_ID = "com.videoworkbench.desktop"
EXPECTED_PRODUCT = "Sublate"
# 打包态探针必须走 resources/sidecar 内的真实 sidecar；不在这里注入 Python 覆盖。

# 内置示例素材：packaged 态探针会真导入它，所以打包前它必须已经在冻结的 sidecar 里。
# 源真源在 video_workbench/resources/demo/，PyInstaller 按 video_workbench_sidecar.spec
# 的 datas 把它带进 resources/sidecar/_internal/video_workbench/resources/demo/。
# 字节数只当「明显不对」的粗筛（0 字节、被截断、换成了别的东西），真值在探针里
# 拿 app.onboard 的 demo_path 现量——这里写死一个数会让换素材变成改脚本。
DEMO_MP4 = "demo_intro.mp4"
DEMO_SOURCE = REPO / "video_workbench" / "resources" / "demo" / DEMO_MP4
DEMO_PACKAGED = (
    DESKTOP / "sidecar" / "_internal" / "video_workbench" / "resources" / "demo" / DEMO_MP4
)
# 预期下限：demo 是 15-20 秒带语音的短片，压到 100 KB 以下基本就是坏包。
DEMO_MIN_BYTES = 100_000


def sha256(path: Path) -> str:
    if not path.is_file():
        return "ABSENT"
    return hashlib.sha256(path.read_bytes()).hexdigest()[:16]


def configs() -> dict[str, str]:
    return {str(path): sha256(path) for path in CONFIG_FILES}


def run(cmd: list[str], cwd: Path, timeout: int = 1200) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    # dsh/agent 壳会全局导出 ELECTRON_RUN_AS_NODE=1；Electron 会退化成纯 Node，
    # 连 --smoke 都会被当成 node 选项报 "bad option"。这里必须清掉。
    env.pop("ELECTRON_RUN_AS_NODE", None)
    env.setdefault("PYTHONIOENCODING", "utf-8")
    return subprocess.run(
        cmd,
        cwd=str(cwd),
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )


def tail(text: str, lines: int = 25) -> str:
    rows = (text or "").strip().splitlines()
    # electron-builder 的 duplicate dependency 列表能有上万字符；报告里只留短行。
    rows = [row if len(row) <= 240 else row[:237] + "..." for row in rows[-lines:]]
    return "\n".join(rows)


def list_asar(asar_path: Path) -> tuple[int, list[str], str]:
    """用项目内 @electron/asar 列 asar 条目；不引入新依赖。"""
    cli = DESKTOP / "node_modules" / "@electron" / "asar" / "bin" / "asar.js"
    if not cli.is_file():
        return 1, [], f"asar cli not found: {cli}"
    proc = subprocess.run(
        ["node", str(cli), "list", str(asar_path)],
        cwd=str(DESKTOP),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=120,
    )
    entries = [
        row.strip().replace("\\", "/") for row in (proc.stdout or "").splitlines() if row.strip()
    ]
    return proc.returncode, entries, tail(proc.stderr, 10)


def listening_ports() -> dict[int, set[int]]:
    """返回 {pid: {port,...}}，只统计 TCP LISTENING。"""
    try:
        proc = subprocess.run(
            ["netstat", "-ano"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
        )
    except OSError:
        return {}
    out: dict[int, set[int]] = {}
    for line in (proc.stdout or "").splitlines():
        match = re.match(r"^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$", line, re.IGNORECASE)
        if not match:
            continue
        port, pid = int(match.group(1)), int(match.group(2))
        out.setdefault(pid, set()).add(port)
    return out


def process_tree(root_pid: int) -> set[int]:
    """尽量取整棵进程树；psutil 不可用时退化为根进程。"""
    pids = {root_pid}
    try:
        import psutil  # type: ignore

        proc = psutil.Process(root_pid)
        pids.update(child.pid for child in proc.children(recursive=True))
    except Exception:
        pass
    return pids


def pid_alive(pid: int | None) -> bool:
    if not pid:
        return False
    try:
        import psutil  # type: ignore

        return psutil.pid_exists(int(pid))
    except Exception:
        proc = subprocess.run(
            ["tasklist", "/FI", f"PID eq {int(pid)}", "/NH"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=20,
        )
        return str(int(pid)) in (proc.stdout or "")


def make_video(directory: Path) -> Path:
    """生成一个 1 秒黑帧 mp4 供 wb-media Range 使用；没有 ffmpeg 就退化成普通文件。"""
    target = directory / "package-probe.mp4"
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        proc = subprocess.run(
            [
                ffmpeg,
                "-y",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=c=black:s=320x180:d=1",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                str(target),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=120,
        )
        if proc.returncode == 0 and target.is_file() and target.stat().st_size >= 4096:
            return target
    target.write_bytes(bytes(range(256)) * 64)
    return target


BILI_SCRIBE_DIR = Path.home() / ".bili-scribe"


def profile_listing() -> dict[str, int]:
    """`~/.bili-scribe` 下的文件清单（相对路径 → 字节数）；目录不存在时返回空字典。

    探针跑的是隔离配置，理论上一个字节都不该落进真实用户目录。只比那六份文件的
    sha256 抓不到「凭空多出一个日志/缓存」——这条判据盯的就是新增文件。
    """
    if not BILI_SCRIBE_DIR.is_dir():
        return {}
    out: dict[str, int] = {}
    for path in BILI_SCRIBE_DIR.rglob("*"):
        if path.is_file():
            out[path.relative_to(BILI_SCRIBE_DIR).as_posix()] = path.stat().st_size
    return out


def tree_manifest(root: Path) -> dict[str, tuple[int, str]]:
    """`{相对路径: (字节数, sha256 前 32 位)}`；目录不存在时返回空字典。

    用来证明「随包发出去的那份 sidecar 与源 sidecar 逐文件一致」。相对路径按 posix
    归一化，免得 Windows 反斜杠把同一份文件算成两个键。
    """
    if not root.is_dir():
        return {}
    manifest: dict[str, tuple[int, str]] = {}
    for path in root.rglob("*"):
        if not path.is_file():
            continue
        digest = hashlib.sha256()
        with open(path, "rb") as handle:
            for chunk in iter(lambda: handle.read(1 << 20), b""):
                digest.update(chunk)
        manifest[path.relative_to(root).as_posix()] = (
            path.stat().st_size,
            digest.hexdigest()[:32],
        )
    return manifest


def software_encode(ffmpeg_exe: Path, encoder: str, target: Path) -> subprocess.CompletedProcess:
    """用指定编码器真出一段 1 秒 MP4（纯 LGPL 构建没有 libx264，走 LGPL 软编链）。"""
    return subprocess.run(
        [
            str(ffmpeg_exe),
            "-y",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc=size=160x120:rate=10:duration=1",
            "-c:v",
            encoder,
            "-pix_fmt",
            "yuv420p",
            str(target),
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=180,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )


def software_decode(ffmpeg_exe: Path, target: Path) -> subprocess.CompletedProcess:
    """把刚出的那段 MP4 解一遍；`returncode == 0` 才说明它是真能播的视频。"""
    return subprocess.run(
        [str(ffmpeg_exe), "-v", "error", "-i", str(target), "-f", "null", "-"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=180,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )


# ================================================================ 防漂移纯函数
# 下面两条判据抽成模块级纯函数（只吃 Path，不读全局 REPO/UNPACKED）的唯一理由：
# tests/wb/test_sidecar_entry.py 要在 tmp_path 里直接调它们验绿验红。
# 调用点仍在 deep_gates，两处不复制第二份实现。

# 随包三份合规文档：改完根源件忘了重打 electron-builder 时，包里留的是上一版。
COMPLIANCE_DOCS = ("THIRD_PARTY_NOTICES.md", "LICENSE", "SECURITY.md")

#: Batch 3 退役的五个引擎包。它们**必须不在**包里——留一份就是安装包凭空胖
#: 400 MB，而所有功能测试全绿（没有任何代码 import 它们，所以测不出问题）。
LEGACY_ENGINE_DIRS = (
    "faster_whisper",
    "ctranslate2",
    "sherpa_onnx",
    "onnxruntime",
    "tokenizers",
)

#: 同一批引擎散落在 `_internal/` 根下的原生库。**只判目录会漏这一层**：
#: PyInstaller 的 hook 有时把 pyd/dll 直接摊到根下而不建子目录。
LEGACY_ENGINE_LIBS = (
    "_sherpa_onnx*.pyd",
    "ctranslate2*.dll",
    "onnxruntime*.dll",
    "tokenizers*.pyd",
)

#: 按需下载的推理底座文件，**绝不随主包分发**。CrispASR 由
#: `models_root/runtimes/crispasr/` 按需拉取并做 SHA-256 校验；主包里出现任何一个
#: 都说明打包机把 `models_root` 一起收进去了（或 spec 的过滤漏了）。
ON_DEMAND_RUNTIME_FILES = (
    "crispasr.exe",
    "ggml-vulkan.dll",
    "ggml-cpu.dll",
)


def check_sidecar_cv2(sidecar_dir: Path) -> tuple[bool, str]:
    """随包 sidecar 的 cv2 在位锁：`_internal/cv2` 在，且至少有一个 `.pyd`。

    防的是 `video_workbench_sidecar.spec` 静默跳过缺失的 opencv-python-headless：
    那时 sidecar 照样能起、`--check` 照样绿，只有竖屏人脸追踪在用户机器上崩。
    干净 CI runner 上 `pip install -r requirements-wb.txt` 少装那一条就是这个形状。
    """
    cv2_dir = sidecar_dir / "_internal" / "cv2"
    if not cv2_dir.is_dir():
        return False, f"缺目录 {cv2_dir}"
    pyds = sorted(p.name for p in cv2_dir.glob("*.pyd"))
    if not pyds:
        return False, f"{cv2_dir} 里没有 .pyd（目录是空壳，人脸追踪必崩）"
    return True, f"{len(pyds)} 个 .pyd：{pyds[0]}"


def check_sidecar_crispasr_clean(sidecar_dir: Path) -> tuple[bool, str]:
    """随包 sidecar 的**反偷渡**锁：旧引擎一个都不许在，CrispASR 底座一个字节都不许在。

    这是 Batch 3 退役 faster-whisper / ctranslate2 / sherpa-onnx / onnxruntime /
    tokenizers 之后，`check_sidecar_sherpa` 与 `check_sidecar_tokenizers` 的合并替代。
    合并而不是留着两个「必须存在」的正向锁，是因为判据方向**反了**：那两个包现在
    应该**不存在**。留着旧函数会让下一个人以为它们还是依赖，去 requirements 里加回来。

    两道判据，缺一条都会漏掉一整类事故：

    1. **旧引擎零残留。** 核 `_internal/` 下没有 `faster_whisper` / `ctranslate2` /
       `sherpa_onnx` / `onnxruntime` / `tokenizers` 这五个目录，也没有
       `_sherpa_onnx*.pyd` / `ctranslate2*.dll` / `onnxruntime*.dll` /
       `tokenizers*.pyd` 这些散落的原生库。**判目录 + 判文件两层**：`spec` 的
       `_BANNED_SUBSTRINGS` 只过滤 binaries/datas 的 dest 名，而 PyInstaller 的
       hook 有时把 pyd 直接摊到 `_internal/` 根下（不建子目录），只判目录会漏。
       现实触发条件：打包机上残留着历史 venv，`pip install` 过旧版本，依赖分析
       把它们重新拖进包——安装包凭空胖 400 MB，而所有功能测试全绿。

    2. **CrispASR 底座零随包。** 整棵 `sidecar_dir` 里不许出现 `crispasr.exe`、
       `ggml-vulkan.dll`、`ggml-cpu.dll`。CrispASR 严格按需下载到
       `models_root/runtimes/crispasr/`（带 SHA-256 校验），主包多背一个 36 MB 的
       exe 加几十 MB 的 ggml DLL 既没必要，也会让「装了就有、没装也能用 CPU」这条
       产品承诺变成两套互相矛盾的现实。**递归遍历整棵树**而不是只看 `_internal/`：
       底座被放进 `_internal/` 之外（例如 resources 根）时同样必须红。

    返回 `(ok, note)`，`note` 在红的时候点名具体路径，绿的时候报扫过的规模。
    """
    internal = sidecar_dir / "_internal"
    if not internal.is_dir():
        return False, f"缺目录 {internal}（sidecar 没被收进包，无从判残留）"

    # ---- 判据 1：旧引擎零残留（目录 + 散落原生库两层） ----
    legacy_dirs = sorted(name for name in LEGACY_ENGINE_DIRS if (internal / name).exists())
    legacy_libs: list[str] = []
    for pattern in LEGACY_ENGINE_LIBS:
        legacy_libs.extend(sorted(p.name for p in internal.glob(pattern)))
    if legacy_dirs or legacy_libs:
        parts: list[str] = []
        if legacy_dirs:
            parts.append(f"目录 {legacy_dirs}")
        if legacy_libs:
            parts.append(f"原生库 {legacy_libs}")
        return False, (
            "退役引擎仍在包里：" + "；".join(parts) + "。"
            "去 requirements-wb.txt 与 video_workbench_sidecar.spec 的 excludes 里查，"
            "并确认打包机 venv 没有残留的历史安装"
        )

    # ---- 判据 2：CrispASR 底座零随包（递归整棵树） ----
    stowaways: list[str] = []
    for path in sidecar_dir.rglob("*"):
        if not path.is_file():
            continue
        low = path.name.lower()
        if low in ON_DEMAND_RUNTIME_FILES:
            stowaways.append(str(path.relative_to(sidecar_dir)))
    if stowaways:
        return False, (
            f"按需底座被偷渡进主包：{sorted(stowaways)}。"
            "CrispASR 必须由 models_root/runtimes/crispasr/ 按需下载（带 SHA-256 校验），"
            "绝不随安装包分发"
        )

    scanned = sum(1 for _ in sidecar_dir.rglob("*"))
    return True, f"无旧引擎残留、无按需底座；扫过 {scanned} 项"


def check_compliance_docs_sync(repo_root: Path, resources_dir: Path) -> list[tuple[str, bool, str]]:
    """随包三份合规文档必须与仓库根源件**原始字节**逐字一致。

    为什么比 sha256 而不是比文本：`read_text()` 会把 CRLF 折成 LF，于是
    ①只换了行尾的文件被算成「相同」（真漂移被洗绿），②内容一致但行尾不同的文件
    被算成「不同」（假红）。两种都是假读数，所以这里一律 `open(p, "rb").read()`。

    防的漂移形状：改完根 `THIRD_PARTY_NOTICES.md` 忘了重打，包里还是上一版；
    用户装到机器上看到的第三方声明就不是 MIT 合规要求的那一份。
    """
    rows: list[tuple[str, bool, str]] = []
    for name in COMPLIANCE_DOCS:
        src = repo_root / name
        dst = resources_dir / name
        if not src.is_file():
            rows.append((name, False, f"仓库根缺 {src}"))
            continue
        if not dst.is_file():
            rows.append((name, False, f"随包缺 {dst}"))
            continue
        with src.open("rb") as fh:
            src_bytes = fh.read()
        with dst.open("rb") as fh:
            dst_bytes = fh.read()
        src_sha = hashlib.sha256(src_bytes).hexdigest()
        dst_sha = hashlib.sha256(dst_bytes).hexdigest()
        if src_sha != dst_sha:
            rows.append(
                (
                    name,
                    False,
                    f"字节不一致：根 {len(src_bytes)} B / 包 {len(dst_bytes)} B"
                    f"（sha {src_sha[:12]} vs {dst_sha[:12]}）—— 改了根源件没重打",
                )
            )
            continue
        rows.append((name, True, f"{len(src_bytes)} B 一致（sha {src_sha[:12]}）"))
    return rows


def deep_gates(check, resources: Path, artifacts: dict) -> None:
    """零 GPL / 瘦身 / 合规的深判据。

    判据实现**不在这里复制**：GPL 扫描、LGPL 执行探针、sidecar 深判据都 import
    `scripts/build_desktop_release.py` 暴露的公开函数（`scan_for_gpl`、
    `probe_lgpl_ffmpeg`、`verify_sidecar`），那边是唯一 owner。
    """
    sys.path.insert(0, str(REPO / "scripts"))
    import build_desktop_release as release

    # (a) 随包 sidecar 的深判据：六份提示词逐字节、示例素材逐字节、零 GPL、
    #     _internal 下被剔除的四个目录、真跑 --check 与 --ytdlp。
    #
    #     判的是**真正出货的那一份** resources/sidecar/，不是构建中间目录
    #     desktop/sidecar/。中间目录的完整性级别取决于它是谁创建的：DSH 沙箱
    #     造出来的目录带 Low Mandatory Level，Windows 会把里面的 exe 降级成
    #     低完整性进程，Chromium sandbox 起不来、FFmpeg 报 0xC0000142 ——
    #     拿它当判据，跨环境复验就会把「环境限制」误报成「产品坏了」。
    #     AGY 宿主机实测：只这一项红，其余 67/68 全绿，正是这个形状。
    problems: list[str] = []
    release.verify_sidecar(problems, resources / "sidecar")
    check(
        "随包 resources/sidecar 深判据（提示词/示例/零 GPL/剔除目录/--check/--ytdlp）",
        not problems,
        "；".join(problems[:6]),
    )
    artifacts["sidecar_problems"] = problems

    # (b) 随包发出去的那一份必须与源 sidecar 逐文件一致 —— 提示词与示例素材的字节
    #     一致性因此也覆盖到真正会装到用户机器上的副本。
    src_manifest = tree_manifest(release.DESKTOP_SIDECAR)
    dst_manifest = tree_manifest(resources / "sidecar")
    only_src = sorted(set(src_manifest) - set(dst_manifest))
    only_dst = sorted(set(dst_manifest) - set(src_manifest))
    differs = sorted(
        rel
        for rel in set(src_manifest) & set(dst_manifest)
        if src_manifest[rel] != dst_manifest[rel]
    )
    check(
        "resources/sidecar 与 desktop/sidecar 逐文件一致",
        bool(src_manifest) and not (only_src or only_dst or differs),
        "源 %d 文件 / 包 %d 文件；缺 %s；多 %s；不同 %s"
        % (len(src_manifest), len(dst_manifest), only_src[:5], only_dst[:5], differs[:5]),
    )
    artifacts["sidecar_files"] = {
        "source": len(src_manifest),
        "packaged": len(dst_manifest),
    }

    # (c) 整棵 win-unpacked 零 GPL 命中（不只 sidecar：ffmpeg、locales 都在这棵树里）。
    findings = release.scan_for_gpl(UNPACKED)
    check(
        "win-unpacked 整棵零 GPL 命中",
        not findings,
        "%d 条：%s" % (len(findings), [str(item) for item in findings[:6]]),
    )
    artifacts["gpl_findings"] = len(findings)

    # (d) 被剔除的四个目录，在随包那一份里也必须真的不在（精确目录名，不做子串匹配）。
    internal = resources / "sidecar" / "_internal"
    present = [name for name in release.FORBIDDEN_INTERNAL_DIRS if (internal / name).exists()]
    check(
        "resources/sidecar/_internal 无 av / av.libs / webview / pythonnet",
        not present,
        str(present),
    )

    # (d2) 随包 sidecar 必须真的带着 cv2 的原生模块。判的是随包那一份，
    #      不是构建中间目录 desktop/sidecar/：CI 从干净 runner 起跑时，
    #      中间目录可能压根没被创建过（不存在 ≠ 通过）。
    cv2_ok, cv2_note = check_sidecar_cv2(resources / "sidecar")
    check("随包 resources/sidecar/_internal/cv2 含 .pyd", cv2_ok, cv2_note)
    artifacts["sidecar_cv2"] = {"ok": cv2_ok, "note": cv2_note}

    # (d2b) **反偷渡双门禁**：退役引擎零残留 + 按需底座零随包。
    #      上一版这里是两条「必须存在」的正向锁（sherpa / tokenizers）。Batch 3 把
    #      那两个包删了，判据方向随之反转——留着正向锁会让下一个人以为它们还是
    #      依赖，去 requirements 里加回来。合成一条单一真源函数，两个失败面各自
    #      点名（哪几个目录/库、哪几个底座文件），修的人不必再猜。
    clean_ok, clean_note = check_sidecar_crispasr_clean(resources / "sidecar")
    check(
        "随包 resources/sidecar 无退役引擎残留、无按需 CrispASR 底座",
        clean_ok,
        clean_note,
    )
    artifacts["sidecar_crispasr_clean"] = {"ok": clean_ok, "note": clean_note}

    # (d3) 三份合规文档必须与仓库根源件原始字节一致。改了根 THIRD_PARTY_NOTICES.md
    #      却忘了重打 electron-builder，包里就还是上一版 —— 用户装到机器上看到的
    #      第三方声明不是当前那一份。这条在「未重打」时**天然红**，是设计。
    doc_rows = check_compliance_docs_sync(REPO, resources)
    for name, ok, note in doc_rows:
        check(f"随包 resources/{name} 与仓库根逐字节一致", ok, note)
    artifacts["compliance_docs"] = [
        {"name": name, "ok": ok, "note": note} for name, ok, note in doc_rows
    ]

    # (d4) MCP 接入壳：随包那一份必须与 desktop/resources-extra 的源**原始字节**一致。
    #      壳用 %~dp0sidecar\ 找 exe，所以它必须和 sidecar 同级落在 resources/ 下；
    #      改了源忘了重打，包里那份会停在上一版，「MCP 接入」在安装版里等于不存在。
    #      比原始字节而不是文本：read_text() 会把 CRLF 折成 LF，行尾漂移会被洗绿。
    mcp_src = DESKTOP / "resources-extra" / "videoworkbench-mcp.cmd"
    mcp_dst = resources / "videoworkbench-mcp.cmd"
    if not mcp_src.is_file():
        check("随包 resources/videoworkbench-mcp.cmd 与源逐字节一致", False, f"缺源 {mcp_src}")
    elif not mcp_dst.is_file():
        check("随包 resources/videoworkbench-mcp.cmd 与源逐字节一致", False, f"随包缺 {mcp_dst}")
    else:
        src_bytes = mcp_src.read_bytes()
        dst_bytes = mcp_dst.read_bytes()
        check(
            "随包 resources/videoworkbench-mcp.cmd 与源逐字节一致",
            src_bytes == dst_bytes,
            f"源 {len(src_bytes)} B / 包 {len(dst_bytes)} B",
        )

    # (e) 随包 ffmpeg 必须是 LGPL 构建（三条真命令；判据在 gpl_scan.probe_lgpl_ffmpeg）。
    bundled_ffmpeg = resources / "ffmpeg" / "bin" / "ffmpeg.exe"
    if not bundled_ffmpeg.is_file():
        check("随包 resources/ffmpeg/bin/ffmpeg.exe 存在", False, str(bundled_ffmpeg))
        return
    probe = release.probe_lgpl_ffmpeg(bundled_ffmpeg)
    check(
        "随包 ffmpeg 是 LGPL 构建（-L / -version / -encoders 三读数）",
        probe.ok,
        str(probe),
    )
    artifacts["ffmpeg_lgpl"] = {
        "ok": probe.ok,
        "bytes": bundled_ffmpeg.stat().st_size,
        "detail": probe.detail,
    }

    # (f) WB_DISABLE_HWENC=1 下真跑一次软编出片：证明纯 LGPL 构建没有 libx264 时
    #     仍然出得了 H.264 MP4（落到 h264_mf / libopenh264 / mpeg4 那条链）。
    sys.path.insert(0, str(REPO))
    from video_workbench.infra.ffmpeg import clear_encoder_cache, detect_software_encoder
    from video_workbench.infra.resources import SOFTWARE_ENCODER_ORDER

    os.environ["WB_DISABLE_HWENC"] = "1"
    clear_encoder_cache()
    try:
        encoder = detect_software_encoder(bundled_ffmpeg)
        # 输出落仓内 build/，不落 %TEMP%：本机实测冻结态 exe / 随包 ffmpeg 在
        # %TEMP%、%APPDATA%、%LOCALAPPDATA%、桌面 下建文件一律 WinError 5
        # （`Error opening output ...: Permission denied`），只有仓内可写。
        # 那会把「产品能出片」误报成「产品坏了」。build/ 整棵 gitignore，跑完即删。
        out_dir = REPO / "build" / "software-encode"
        shutil.rmtree(out_dir, ignore_errors=True)
        out_dir.mkdir(parents=True, exist_ok=True)
        clip = out_dir / "software-encode.mp4"
        encode = software_encode(bundled_ffmpeg, encoder, clip)
        decode = software_decode(bundled_ffmpeg, clip) if clip.is_file() else None
        clip_bytes = clip.stat().st_size if clip.is_file() else 0
        decode_rc = decode.returncode if decode is not None else -1
        check(
            "WB_DISABLE_HWENC=1 下随包 ffmpeg 真出 MP4 且能解回",
            encode.returncode == 0 and clip_bytes >= 4096 and decode_rc == 0,
            "encoder=%s size=%s encode=%s decode=%s %s"
            % (
                encoder,
                clip_bytes,
                encode.returncode,
                decode_rc,
                tail((encode.stderr or "") + chr(10) + (decode.stderr if decode else ""), 4),
            ),
        )
        check(
            "软编链没退回 libx264（纯 LGPL 构建里它不存在）",
            encoder in SOFTWARE_ENCODER_ORDER and encoder != "libx264",
            "encoder=%s order=%s" % (encoder, list(SOFTWARE_ENCODER_ORDER)),
        )
        artifacts["software_encode"] = {"encoder": encoder, "bytes": clip_bytes}
    finally:
        os.environ.pop("WB_DISABLE_HWENC", None)
        clear_encoder_cache()
        shutil.rmtree(REPO / "build" / "software-encode", ignore_errors=True)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    """命令行开关。不带参数时行为与以前逐字相同（构建 + 全量判据）。"""
    parser = argparse.ArgumentParser(
        description="桌面打包验收：配置面 + 产物面 + 打包态探针（含 demo 闭环）。",
    )
    parser.add_argument(
        "--no-build",
        action="store_true",
        help=(
            "跳过 npm run package:dir，复用 desktop/release/win-unpacked 现有产物。"
            "CI 里 package 与 accept 分两步跑时用，免得同一份产物打两遍；"
            "跳过后产物清单、asar 内容、打包态探针等判据照旧全跑。"
        ),
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    # 控制台默认 GBK 时，中文检查名与 electron-builder 的 • 项目符号会直接抛
    # UnicodeEncodeError；验收脚本自己先把标准输出切到 UTF-8 替换模式。
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    checks: list[dict] = []
    before = configs()
    before_profile = profile_listing()
    started = time.strftime("%Y-%m-%dT%H:%M:%S")

    def check(name: str, ok: bool, note: str = "") -> None:
        checks.append({"name": name, "ok": bool(ok), "note": note})
        print(("PASS " if ok else "FAIL ") + name + ("  " + note if note else ""), flush=True)

    # ---------------------------------------------------------------- 配置面
    builder = (DESKTOP / "electron-builder.yml").read_text(encoding="utf-8")
    package = json.loads((DESKTOP / "package.json").read_text(encoding="utf-8"))
    check("electron-builder appId", f"appId: {EXPECTED_APP_ID}" in builder)
    check("electron-builder productName", f"productName: {EXPECTED_PRODUCT}" in builder)
    check(
        "electron-builder asar: true",
        re.search(r"^asar:\s*true\s*$", builder, re.MULTILINE) is not None,
    )
    for pattern in (
        "dist/**",
        "dist-electron/**",
        "electron/job-object.ps1",
        # 字体 woff2 已由 Vite 带 hash 打进 dist/assets，asar 里只留授权文件。
        "assets/fonts/licenses/**",
        # 双保险：dependencies 已清空（全部构建期依赖在 devDependencies），
        # 这一行拦住将来有人往 dependencies 里加包时 node_modules 悄悄回包。
        "!node_modules/**",
        # 第一道是 build/strip-smoke-runner.cjs，这一行是第二道。
        "!dist-electron/electron/smoke-runner.js",
        "package.json",
    ):
        check(f"files 覆盖 {pattern}", pattern in builder)
    check(
        "files 不再打包 electron/**/*",
        "electron/**/*" not in builder,
    )
    check(
        "extraResources 映射 THIRD_PARTY_NOTICES.md 与 LICENSE",
        "../THIRD_PARTY_NOTICES.md" in builder and "../LICENSE" in builder,
    )
    check(
        "extraResources 挂 sidecar 目录",
        "extraResources:" in builder and re.search(r"to:\s*sidecar\b", builder) is not None,
    )
    check(
        "extraResources 挂 ffmpeg 目录（落点 resources/ffmpeg，内含 bin/）",
        re.search(r"^\s*-\s*from:\s*ffmpeg\s*$", builder, re.MULTILINE) is not None
        and re.search(r"^\s*to:\s*ffmpeg\s*$", builder, re.MULTILINE) is not None,
    )
    check(
        "extraResources 映射 SECURITY.md",
        "../SECURITY.md" in builder,
    )
    # MCP 接入壳：装到 <install>\resources\videoworkbench-mcp.cmd（与 sidecar 同级）。
    mcp_shim_source = DESKTOP / "resources-extra" / "videoworkbench-mcp.cmd"
    check(
        "extraResources 映射 resources-extra/videoworkbench-mcp.cmd 且源文件在",
        "resources-extra/videoworkbench-mcp.cmd" in builder and mcp_shim_source.is_file(),
        str(mcp_shim_source),
    )
    check(
        "electronLanguages 只留 zh-CN / en-US",
        re.search(r"^electronLanguages:\s*$", builder, re.MULTILINE) is not None
        and "zh-CN" in builder
        and "en-US" in builder,
    )
    check(
        "npmRebuild: false（无原生模块，跳过 rebuild）",
        re.search(r"^npmRebuild:\s*false\s*$", builder, re.MULTILINE) is not None,
    )
    win_block = builder.split("win:", 1)[1] if "win:" in builder else ""
    check(
        "Windows 三目标 nsis + zip + dir",
        "- nsis" in win_block and "- zip" in win_block and "- dir" in win_block,
    )
    # 卸载不删用户数据：%APPDATA%\VideoWorkbench 由这一行守住，%USERPROFILE%\.video-workbench
    # 由 build/installer.nsh 的 customUnInstall 显式声明保留。
    check(
        "nsis deleteAppDataOnUninstall: false（卸载不删用户数据）",
        re.search(r"^\s*deleteAppDataOnUninstall:\s*false\s*$", builder, re.MULTILINE) is not None,
    )
    check(
        "nsis include 挂 build/installer.nsh（进程占用护栏）",
        re.search(r"^\s*include:\s*build/installer\.nsh\s*$", builder, re.MULTILINE) is not None
        and (DESKTOP / "build" / "installer.nsh").is_file(),
        str(DESKTOP / "build" / "installer.nsh"),
    )
    # 应用图标（Phase 4 S1）：一份真源三处消费 —— 打包配置的 win/nsis 四键、
    # extraResources 挂到 resources/icon.ico 供运行期读、以及 electron/app-icon.ts
    # 的 dev/packaged 两分支。这里逐处核，不靠「记得配」。
    icon_ico = DESKTOP / "build" / "icon.ico"
    icon_png = DESKTOP / "build" / "icon.png"
    ico_bytes = icon_ico.read_bytes() if icon_ico.is_file() else b""
    check(
        "desktop/build/icon.ico 存在且非空",
        len(ico_bytes) > 0,
        f"{len(ico_bytes)} B" if ico_bytes else str(icon_ico),
    )
    # ICO 文件头：reserved(2)=0 + type(2)=1。只认这 4 个字节，不猜扩展名。
    check(
        "desktop/build/icon.ico 是合法 ICO（魔数 \\x00\\x00\\x01\\x00）",
        ico_bytes[:4] == b"\x00\x00\x01\x00",
        ico_bytes[:4].hex() if ico_bytes else "ABSENT",
    )
    check(
        "desktop/build/icon.png 存在（256×256 源图）",
        icon_png.is_file() and icon_png.stat().st_size > 0,
        f"{icon_png.stat().st_size} B" if icon_png.is_file() else str(icon_png),
    )
    check(
        "win.icon: build/icon.ico",
        re.search(r"^\s*icon:\s*build/icon\.ico\s*$", builder, re.MULTILINE) is not None,
    )
    for key in ("installerIcon", "uninstallerIcon", "installerHeaderIcon"):
        check(
            f"nsis.{key}: build/icon.ico",
            re.search(r"^\s*" + key + r":\s*build/icon\.ico\s*$", builder, re.MULTILINE)
            is not None,
        )
    check(
        "extraResources 挂 build/icon.ico → resources/icon.ico（运行期窗口图标）",
        re.search(r"^\s*-\s*from:\s*build/icon\.ico\s*$", builder, re.MULTILINE) is not None
        and re.search(r"^\s*to:\s*icon\.ico\s*$", builder, re.MULTILINE) is not None,
    )
    # 打包态下 appRoot 在 app.asar 内，build/ 不进包，所以运行期只能读
    # process.resourcesPath。这条断言钉住「真的那样解析」，防止有人把它改回 appRoot。
    app_icon_source = (DESKTOP / "electron" / "app-icon.ts").read_text(encoding="utf-8")
    check(
        "electron/app-icon.ts 按 resourcesPath 解析打包态图标",
        "resourcesPath" in app_icon_source and "build" in app_icon_source,
        f"{len(app_icon_source)} 字符",
    )
    if UNPACKED.is_dir():
        # 只在真打过包时核：--no-build 走纯静态检查，这一条按 skip 语义放过。
        packaged_icon = UNPACKED / "resources" / "icon.ico"
        check(
            "release/win-unpacked/resources/icon.ico 已落盘",
            packaged_icon.is_file() and packaged_icon.stat().st_size == len(ico_bytes),
            f"{packaged_icon.stat().st_size} B" if packaged_icon.is_file() else "ABSENT",
        )
    installer_source = (DESKTOP / "build" / "installer.nsh").read_text(encoding="utf-8")
    check(
        "installer.nsh 拦 VideoWorkbench.exe 与 sidecar 两个进程",
        "WB_CHECK_PROCESS_NOT_RUNNING" in installer_source
        and "VideoWorkbenchSidecar.exe" in installer_source
        and "customUnInstall" in installer_source,
        "%d 字符" % len(installer_source),
    )
    # 两个产物的名字必须能分辨：安装包带 Setup、便携包带 portable。
    check(
        "nsis / zip 产物名可分辨（Setup vs portable）",
        "Setup" in builder and "portable" in builder and "${ext}" in builder,
    )
    scripts = package.get("scripts", {})
    package_dir = scripts.get("package:dir", "")
    check(
        "package:dir 命令存在",
        bool(package_dir)
        and "npm run build" in package_dir
        and "electron-builder --win --dir" in package_dir,
    )
    # 三个打包入口必须都先过 strip:smoke-runner 这一个单点。
    # 为什么盯这个：app.asar 里带着 dev 期的 smoke-runner 就等于把调试入口
    # 一起发了出去；strip 是三处共用的一份实现（desktop/build/strip-smoke-runner.cjs），
    # 谁漏了谁就把 dev junk 带进 asar。这里按脚本原文逐个核，不按「记得改」。
    for name, target in (
        ("package:dir", "--win --dir"),
        ("package:nsis", "--win nsis"),
        ("package:release", "--win nsis zip dir"),
    ):
        command = scripts.get(name, "")
        check(
            f"{name} 先过 strip:smoke-runner 再 electron-builder {target}",
            "npm run strip:smoke-runner" in command
            and target in command
            and command.index("npm run strip:smoke-runner") < command.index(target),
            command or "（缺失）",
        )
    strip_script = DESKTOP / "build" / "strip-smoke-runner.cjs"
    check(
        "desktop/build/strip-smoke-runner.cjs 存在（三处共用的唯一实现）",
        strip_script.is_file(),
        f"{strip_script.stat().st_size} B" if strip_script.is_file() else str(strip_script),
    )
    strip_source = strip_script.read_text(encoding="utf-8") if strip_script.is_file() else ""
    check(
        "strip 脚本用字面量匹配 smoke-runner require（不用正则模糊匹配）",
        'require("./smoke-runner")' in strip_source
        and "smoke-runner require not found" in strip_source,
        f"{len(strip_source)} 字符",
    )
    # tsc 产物里那条 require 只该出现一次；strip 之后 main.js 里不能再有它。
    main_js = DESKTOP / "dist-electron" / "electron" / "main.js"
    if main_js.is_file():
        main_text = main_js.read_text(encoding="utf-8")
        smoke_requires = main_text.count('require("./smoke-runner")')
        check(
            "dist-electron/electron/main.js 的 smoke-runner require 至多一处",
            smoke_requires <= 1,
            f"{smoke_requires} 处",
        )
    else:
        check(
            "dist-electron/electron/main.js 存在（npm run build 产物）",
            False,
            str(main_js),
        )
    source_sidecar = DESKTOP / "sidecar" / "VideoWorkbenchSidecar.exe"
    check(
        "desktop/sidecar/VideoWorkbenchSidecar.exe 存在",
        source_sidecar.is_file(),
        f"{source_sidecar.stat().st_size} B" if source_sidecar.is_file() else str(source_sidecar),
    )
    gitignore = (DESKTOP / ".gitignore").read_text(encoding="utf-8")
    check(
        ".gitignore 忽略 release/ 与 dist*",
        all(line.strip() in gitignore for line in ("release/", "dist/", "dist-electron/")),
    )
    check(".gitignore 忽略 sidecar/", "sidecar/" in gitignore)

    # 示例素材前置检查：打包态探针会真导入它，缺了 probe 里那组 ★ 断言必红，
    # 而且红在「skipped_reason 非空」上，看起来像产品坏了。这里先一步判死，
    # 把「包陈旧」和「产品缺陷」分开——旧 sidecar 产物没有 demo（demo 是 S2 才加的）。
    check(
        f"源示例素材 {DEMO_MP4} 在位",
        DEMO_SOURCE.is_file() and DEMO_SOURCE.stat().st_size >= DEMO_MIN_BYTES,
        f"{DEMO_SOURCE.stat().st_size} B" if DEMO_SOURCE.is_file() else str(DEMO_SOURCE),
    )
    check(
        f"冻结 sidecar 内带 {DEMO_MP4}（旧产物没有它）",
        DEMO_PACKAGED.is_file() and DEMO_PACKAGED.stat().st_size >= DEMO_MIN_BYTES,
        f"{DEMO_PACKAGED.stat().st_size} B"
        if DEMO_PACKAGED.is_file()
        else f"{DEMO_PACKAGED} 缺失 —— 多半复用了 S2 之前的旧 sidecar 产物",
    )

    # ---------------------------------------------------------------- 真打包
    if args.no_build:
        # 跳过构建不等于跳过判据：下面产物清单、asar 内容、打包态探针一条不少。
        # 构建是否新鲜由调用方负责（CI 里上一步刚跑过 package:dir）。
        check(
            "跳过 npm run package:dir（--no-build，复用现有产物）",
            True,
            f"reuse {UNPACKED}",
        )
    else:
        print(".... npm run package:dir（可能数分钟）", flush=True)
        build = run(["cmd", "/c", "npm run package:dir"], DESKTOP, timeout=1800)
        check(
            "npm run package:dir 退出码 0",
            build.returncode == 0,
            f"exit={build.returncode}; {tail((build.stdout or '') + chr(10) + (build.stderr or ''), 18)}",
        )

    artifacts: dict[str, object] = {}
    if not EXE.is_file():
        check("VideoWorkbench.exe 产物存在", False, str(EXE))
        artifacts = {"root": str(UNPACKED), "exe": None}
    else:
        check("VideoWorkbench.exe 产物存在", True, f"{EXE.stat().st_size} B")
        resources = UNPACKED / "resources"
        asar = resources / "app.asar"
        check(
            "resources/app.asar 存在",
            asar.is_file(),
            f"{asar.stat().st_size if asar.is_file() else 0} B",
        )
        unpacked_script = resources / "app.asar.unpacked" / "electron" / "job-object.ps1"
        check(
            "app.asar.unpacked/electron/job-object.ps1 存在",
            unpacked_script.is_file(),
            str(unpacked_script),
        )
        if asar.is_file():
            rc, entries, err = list_asar(asar)
            # 字体 woff2 不再进 asar（Vite 带 hash 打进了 dist/assets），
            # 但授权文件必须还在 —— 那是 AGENTS.md 第七节不变量第 4 条。
            wanted = [
                "/dist/index.html",
                "/dist-electron/electron/main.js",
                "/assets/fonts/licenses/MiSans-LICENSE.pdf",
                "/assets/fonts/licenses/Geist-OFL-1.1.txt",
                "/electron/job-object.ps1",
            ]
            missing = [item for item in wanted if item not in entries]
            check(
                "app.asar 含 dist / dist-electron / 字体授权 / electron/job-object.ps1",
                rc == 0 and not missing,
                ("asar rc=" + str(rc) + " " + err if rc else "")
                + (("缺 " + "、".join(missing)) if missing else ""),
            )
            # 瘦身三条：node_modules 零命中、asar 内 woff2 零命中、
            # dist 里那 5 份带 hash 的 woff2 还在（否则字体全没了）。
            asar_node_modules = [e for e in entries if e.startswith("/node_modules/")]
            check(
                "app.asar node_modules 零命中",
                rc == 0 and not asar_node_modules,
                f"{len(asar_node_modules)} 条" if asar_node_modules else "0 条",
            )
            asar_font_woff2 = [
                e for e in entries if e.startswith("/assets/fonts/") and e.endswith(".woff2")
            ]
            check(
                "app.asar assets/fonts 下 woff2 零命中",
                rc == 0 and not asar_font_woff2,
                f"{len(asar_font_woff2)} 条" if asar_font_woff2 else "0 条",
            )
            all_woff2 = [e for e in entries if e.endswith(".woff2")]
            check(
                "app.asar 内 dist/assets 的 woff2 仍在（应为 5 份）",
                rc == 0 and len(all_woff2) == 5,
                f"{len(all_woff2)} 份: " + json.dumps(all_woff2[:8], ensure_ascii=False),
            )
            # Vite 给字体文件名带 hash，所以按前缀认人：正则吃掉那 8 位 hash。
            # 这条和上面那条不重复——上面数份数（防整批丢失），这条钉正文字体本身在。
            body_font = [
                e
                for e in entries
                if re.match(r"^/dist/assets/MiSans-Regular-[A-Za-z0-9_-]+\.woff2$", e)
            ]
            check(
                "app.asar 含 dist/assets/MiSans-Regular-*.woff2",
                rc == 0 and len(body_font) == 1,
                json.dumps(body_font, ensure_ascii=False),
            )
            notice = resources / "THIRD_PARTY_NOTICES.md"
            license_file = resources / "LICENSE"
            check(
                "resources/THIRD_PARTY_NOTICES.md 存在",
                notice.is_file(),
                f"{notice.stat().st_size} B" if notice.is_file() else str(notice),
            )
            check(
                "resources/LICENSE 存在",
                license_file.is_file(),
                f"{license_file.stat().st_size} B" if license_file.is_file() else str(license_file),
            )
            dev_junk_patterns = (
                "electron/smoke",
                "m2-selftest.cjs",
                "run-electron.cjs",
                "smoke-runner",
            )
            dev_junk = [
                entry
                for entry in entries
                if any(pattern in entry for pattern in dev_junk_patterns)
                or (entry.startswith("/electron/") and entry.endswith(".ts"))
            ]
            check(
                "app.asar dev-junk 0 命中",
                not dev_junk,
                json.dumps(dev_junk[:10], ensure_ascii=False),
            )
            artifacts = {
                "root": str(UNPACKED),
                "exe": {"path": str(EXE), "bytes": EXE.stat().st_size},
                "app_asar": {"path": str(asar), "bytes": asar.stat().st_size},
                "asar_entries_sample": entries[:15],
                "asar_entry_count": len(entries),
                "third_party_notices": str(notice) if notice.is_file() else None,
                "license": str(license_file) if license_file.is_file() else None,
            }
        sidecar_dir = resources / "sidecar"
        sidecar_exe = sidecar_dir / "VideoWorkbenchSidecar.exe"
        check("resources/sidecar 存在", sidecar_dir.is_dir(), str(sidecar_dir))
        check(
            "resources/sidecar/VideoWorkbenchSidecar.exe 存在",
            sidecar_exe.is_file(),
            f"{sidecar_exe.stat().st_size} B" if sidecar_exe.is_file() else str(sidecar_exe),
        )
        artifacts["sidecar_dir"] = str(sidecar_dir) if sidecar_dir.is_dir() else None
        artifacts["sidecar_exe"] = str(sidecar_exe) if sidecar_exe.is_file() else None

        # 瘦身：locales 只留中英两份。electronLanguages 写错时这里是 55 份 / 51 MB。
        locales_dir = UNPACKED / "locales"
        paks = sorted(p.name for p in locales_dir.glob("*.pak")) if locales_dir.is_dir() else []
        check(
            "win-unpacked/locales 只留 zh-CN.pak + en-US.pak",
            paks == ["en-US.pak", "zh-CN.pak"],
            f"{len(paks)} 份: " + json.dumps(paks[:12], ensure_ascii=False),
        )
        artifacts["locales"] = paks

        # 深判据：零 GPL 全树扫描 / 随包 ffmpeg 的 LGPL 执行探针 / 软编真出片。
        # 判据实现在 scripts/build_desktop_release.py（唯一 owner），这里只调。
        deep_gates(check, resources, artifacts)

    # ---------------------------------------------------------------- 打包态探针
    probe: dict = {}
    probe_rc: int | None = None
    observed_listeners: dict[str, list[int]] = {}
    probe_out = Path(tempfile.gettempdir()).resolve() / "wb-package-probe.json"
    if probe_out.exists():
        probe_out.unlink()
    temp_root = Path(tempfile.mkdtemp(prefix="wb-desktop-accept-"))
    video = make_video(temp_root)

    if EXE.is_file():
        env = dict(os.environ)
        env.pop("ELECTRON_RUN_AS_NODE", None)
        # 打包态必须验"包里自带的 sidecar"，不能被开发壳里的覆盖变量劫持：
        # WB_SIDECAR_EXE / WB_PYTHON_EXE 一旦从父进程继承进来，exe 就会去连开发机的
        # python 而不是随包的 resources/sidecar，读数变成 sidecarMode=python 的假红。
        env.pop("WB_SIDECAR_EXE", None)
        env.pop("WB_PYTHON_EXE", None)
        env.update(
            {
                "PYTHONIOENCODING": "utf-8",
                "WB_PACKAGE_PROBE_OUT": str(probe_out),
                "WB_SMOKE_VIDEO": str(video),
                "WB_MEDIA_ROOTS": str(temp_root),
                "WB_REPO_ROOT": str(REPO),
            }
        )
        print(".... VideoWorkbench.exe --package-probe", flush=True)
        proc = subprocess.Popen(
            [str(EXE), "--package-probe"],
            cwd=str(UNPACKED),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        deadline = time.time() + 240
        stdout_text = ""
        stderr_text = ""
        try:
            while time.time() < deadline and proc.poll() is None:
                tree = process_tree(proc.pid)
                for pid, ports in listening_ports().items():
                    if pid in tree:
                        observed_listeners.setdefault(
                            str(pid), sorted(set(observed_listeners.get(str(pid), [])) | ports)
                        )
                if probe_out.exists():
                    break
                time.sleep(1.0)
            tree = process_tree(proc.pid)
            for pid, ports in listening_ports().items():
                if pid in tree:
                    observed_listeners.setdefault(
                        str(pid), sorted(set(observed_listeners.get(str(pid), [])) | ports)
                    )
        finally:
            try:
                stdout_text, stderr_text = proc.communicate(timeout=180)
            except subprocess.TimeoutExpired:
                proc.kill()
                stdout_text, stderr_text = proc.communicate(timeout=30)
            probe_rc = proc.returncode
        if probe_out.is_file():
            probe = json.loads(probe_out.read_text(encoding="utf-8"))
            check("打包态探针 JSON 存在", True, str(probe_out))
        else:
            check(
                "打包态探针 JSON 存在",
                False,
                tail((stdout_text or "") + "\n" + (stderr_text or ""), 20),
            )
        check("打包态探针退出码 0", probe_rc == 0, f"exit={probe_rc}")
    else:
        check("打包态探针可执行", False, "exe 不存在")

    if probe:
        check(
            "打包态探针 sidecarMode == packaged-sidecar",
            probe.get("sidecarMode") == "packaged-sidecar",
            f"sidecarMode={probe.get('sidecarMode')} sidecarPid={probe.get('sidecarPid')}",
        )
        check(
            "打包态探针 RPC 往返 sidecarPid 非空",
            bool(probe.get("sidecarPid")),
            f"sidecarPid={probe.get('sidecarPid')}",
        )
        info = probe.get("appInfo") or {}
        check(
            "app.info 往返",
            bool(info.get("name")),
            f"name={info.get('name')} version={info.get('version')}",
        )
        config_name = Path(str(info.get("config_path") or "")).name
        db_name = Path(str(info.get("db_path") or "")).name
        check(
            "app.info config_path 指向 workbench.json",
            config_name == "workbench.json",
            f"config_path={info.get('config_path')}",
        )
        check(
            "app.info db_path 指向 wb.db",
            db_name == "wb.db",
            f"db_path={info.get('db_path')}",
        )
        prefs = probe.get("prefs") or {}
        before_flag = (prefs.get("before") or {}).get("dev_tools_visible")
        roundtrip = (
            isinstance(before_flag, bool)
            and (prefs.get("flipped") or {}).get("dev_tools_visible") is (not before_flag)
            and (prefs.get("after") or {}).get("dev_tools_visible") is (not before_flag)
            and (prefs.get("final") or {}).get("dev_tools_visible") is before_flag
        )
        check("app.desktop_prefs.get/put 往返", roundtrip, f"before={before_flag}")
        security = probe.get("security") or {}
        check(
            "四不变量 contextIsolation/nodeIntegration/sandbox/webSecurity",
            security.get("contextIsolation") is True
            and security.get("nodeIntegration") is False
            and security.get("sandbox") is True
            and security.get("webSecurity") is True,
            json.dumps(security, ensure_ascii=False),
        )
        media = probe.get("media") or {}
        range_status = (media.get("range") or {}).get("status")
        denied_status = (media.get("unauthorized") or {}).get("status")
        check("wb-media:// 206 Range", range_status == 206, f"status={range_status}")
        check("wb-media:// 越权 403", denied_status == 403, f"status={denied_status}")

        # ★ 打包态 demo 端到端闭环（kickoff 第 130-135 行）+ onboard（第 145 行）。
        # probe 内部已经逐条断过（结果在 probe["checks"] 里），这里从载荷再断一遍：
        # 一是给报告留下可读的结构化读数（失败时不用翻 checks 数组），
        # 二是 checks 只留 name/ok/note，形状变化时这一层还能独立抓到。
        demo = probe.get("demo") or {}
        payload = demo.get("payload") or {}
        lib_project = demo.get("library") or {}
        again = demo.get("again") or {}
        onboard = demo.get("onboard") or {}
        demo_range = demo.get("range") or {}
        demo_path = str(payload.get("path") or "")
        check(
            "打包态 app.demo.import imported===1",
            payload.get("imported") == 1,
            f"imported={payload.get('imported')} skipped_reason={payload.get('skipped_reason')!r}",
        )
        check(
            "打包态 app.demo.import name===demo_intro",
            payload.get("name") == DEMO_MP4.rsplit(".", 1)[0],
            f"name={payload.get('name')}",
        )
        check(
            "打包态 app.demo.import project_id 非空",
            bool(payload.get("project_id")),
            f"project_id={payload.get('project_id')}",
        )
        check(
            "打包态 demo path 不在只读 resources/ 下",
            bool(demo_path) and re.search(r"[\\/]resources[\\/]", demo_path, re.IGNORECASE) is None,
            f"path={demo_path}",
        )
        check(
            "打包态 demo path 落在隔离 media_root 下",
            demo.get("insideMediaRoot") is True,
            f"path={demo_path} media_root={demo.get('isolatedMediaRoot')}",
        )
        check(
            "隔离 media_root 不在用户数据目录 ~/.video-workbench 下",
            bool(demo.get("isolatedMediaRoot")) and demo.get("mediaRootIsUserData") is False,
            f"media_root={demo.get('isolatedMediaRoot')} user_data={demo.get('mediaRootIsUserData')}",
        )
        check(
            "打包态 demo 落盘字节与源一致",
            demo.get("demoBytes")
            and demo.get("demoBytes") == demo.get("demoSourceBytes")
            and demo.get("demoBytes") >= DEMO_MIN_BYTES,
            f"imported={demo.get('demoBytes')} B source={demo.get('demoSourceBytes')} B",
        )
        check(
            "打包态 library.get 项目在册且含 source 资产",
            bool(lib_project.get("id")) and "source" in (lib_project.get("kinds") or []),
            f"id={lib_project.get('id')} kinds={json.dumps(lib_project.get('kinds'), ensure_ascii=False)}",
        )
        check(
            "打包态 library.get 素材真落盘（bytes>0 且 missing 为空）",
            (lib_project.get("bytes") or 0) > 0 and lib_project.get("missing") == [],
            f"bytes={lib_project.get('bytes')} missing={json.dumps(lib_project.get('missing'), ensure_ascii=False)}",
        )
        check(
            "打包态 app.demo.import 幂等（project_id 相同且 imported 归零）",
            bool(again.get("project_id"))
            and again.get("project_id") == payload.get("project_id")
            and again.get("imported") == 0,
            f"first={payload.get('project_id')} again={again.get('project_id')} imported={again.get('imported')}",
        )
        check(
            "打包态 app.onboard ffmpeg_source===bundled",
            onboard.get("ffmpeg_source") == "bundled",
            f"ffmpeg_source={onboard.get('ffmpeg_source')}",
        )
        check(
            "打包态 app.onboard demo_available===true",
            onboard.get("demo_available") is True,
            f"demo_available={onboard.get('demo_available')} demo_path={onboard.get('demo_path')}",
        )
        check(
            "打包态 llm.local.probe 正常返回（结构合法）",
            isinstance(demo.get("llm"), dict),
            json.dumps(demo.get("llm"), ensure_ascii=False)[:200],
        )
        check(
            "打包态 demo path 可被 wb-media:// 读取（206）",
            demo_range.get("status") == 206,
            f"status={demo_range.get('status')} source={demo_range.get('source')}",
        )

        for item in probe.get("checks") or []:
            if not item.get("ok"):
                check("探针子项：" + str(item.get("name")), False, str(item.get("note") or ""))

    check(
        "运行期零新增 TCP LISTENING",
        not observed_listeners,
        json.dumps(observed_listeners, ensure_ascii=False),
    )

    # ---------------------------------------------------------------- 孤儿与配置
    if probe:
        sidecar_pid = probe.get("sidecarPid")
        helper_pid = probe.get("jobObjectPid")
        time.sleep(1.5)
        check(
            "退出后无 sidecar / Job Object 孤儿",
            not pid_alive(sidecar_pid) and not pid_alive(helper_pid),
            f"sidecar={sidecar_pid} helper={helper_pid}",
        )

    # ---------------------------------------------------------------- 冻结态 MCP
    # S4 的交付物是「MCP 客户端能直接拉起装好的那一份」。两条腿（sidecar 直拉 / cmd 壳）
    # 的判据只住在 scripts/probe_frozen_mcp.py，这里只做接线，不复制第二份。
    sys.path.insert(0, str(REPO / "scripts"))
    import probe_frozen_mcp

    def ports_for(pids: set[int]) -> list[tuple[int, str]]:
        """把本脚本的 listening_ports()（pid → 端口集合）翻成探针要的 (端口, pid) 列表。"""
        rows: list[tuple[int, str]] = []
        for pid, ports in listening_ports().items():
            if int(pid) in pids:
                rows.extend((int(port), str(pid)) for port in sorted(ports))
        return rows

    artifacts["frozen_mcp"] = probe_frozen_mcp.run_frozen_mcp_probe(
        UNPACKED / "resources",
        repo_root=REPO,
        check=check,
        listening_ports=ports_for,
        process_tree=process_tree,
        pid_alive=pid_alive,
    )
    after = configs()
    changed = {
        path: {"before": before.get(path), "after": after.get(path)}
        for path in before
        if before.get(path) != after.get(path)
    }
    check(
        "六份真实配置/数据文件 sha256 前后一致",
        not changed,
        json.dumps(changed, ensure_ascii=False),
    )
    # 六份 sha 只盯已知文件；这条盯「凭空多出来」的东西——探针跑的是隔离配置，
    # 真实 ~/.bili-scribe 下一个新文件都不该出现（日志、缓存、备份都算）。
    after_profile = profile_listing()
    appeared = sorted(set(after_profile) - set(before_profile))
    vanished = sorted(set(before_profile) - set(after_profile))
    grown = sorted(
        key
        for key in set(before_profile) & set(after_profile)
        if before_profile[key] != after_profile[key]
    )
    check(
        "隔离探针没往真实 ~/.bili-scribe 落新文件",
        not (appeared or vanished or grown),
        "新增 %s；消失 %s；变字节 %s（现读 %d 个文件）"
        % (appeared[:6], vanished[:6], grown[:6], len(after_profile)),
    )
    artifacts["userProfileFiles"] = {
        "before": len(before_profile),
        "after": len(after_profile),
    }

    ok = all(item["ok"] for item in checks)
    payload = {
        "root": str(UNPACKED),
        "noBuild": bool(args.no_build),
        "startedAt": started,
        "finishedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "checks": checks,
        "artifacts": artifacts,
        "probe": probe,
        "probeExit": probe_rc,
        "observedTcpListeners": observed_listeners,
        "configSha256": {"before": before, "after": after},
        "verdict": "PASS" if ok else "FAIL",
    }
    OUT.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"RESULT {OUT}", flush=True)
    print(f"VERDICT {'PASS' if ok else 'FAIL'} (EXIT={0 if ok else 1})", flush=True)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
