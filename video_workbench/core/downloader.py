"""yt-dlp 下载器（方案书 5.3.4）：子进程 + JSON 进度、进程树取消与失败分类。"""

from __future__ import annotations

import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Iterable
import urllib.parse

from ..app.errors import WBError
from ..infra.ffmpeg import resolve_binary
from .downloader_runner import default_runner

ALLOWED_DOWNLOAD_DOMAINS: tuple[str, ...] = (
    "bilibili.com",
    "b23.tv",
    "bili2233.cn",
    "youtube.com",
    "youtu.be",
    "youtube-nocookie.com",
)
_BARE_TARGET_RE = re.compile(r"^[A-Za-z0-9]+$")


def validate_download_url(url: str) -> str:
    """校验下载链接：禁控制字符/空白/连字符前缀，仅允许白名单域名的 http(s) URL。"""
    if not isinstance(url, str):
        raise WBError("VALIDATION", "下载链接必须是字符串")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in url):
        raise WBError("VALIDATION", "下载链接包含非法控制字符")
    text = url.strip(" ")
    if not text or text.startswith("-") or any(ch.isspace() for ch in text):
        raise WBError("VALIDATION", "下载链接格式不合法", text[:200])
    try:
        parsed = urllib.parse.urlparse(text)
    except ValueError as exc:
        raise WBError("VALIDATION", "下载链接格式不合法", str(exc)) from exc
    if parsed.scheme.lower() not in {"http", "https"}:
        raise WBError("VALIDATION", "下载链接仅支持 http/https 协议", text[:200])
    if parsed.username or parsed.password:
        raise WBError("VALIDATION", "下载链接不允许携带凭据", text[:200])
    host = (parsed.hostname or "").lower()
    if not host or not any(host == d or host.endswith("." + d) for d in ALLOWED_DOWNLOAD_DOMAINS):
        raise WBError("VALIDATION", f"不允许的下载域名：{host or text[:120]}")
    return text


def _guard_cli_url(url: str) -> str:
    """CLI 入口校验：拒绝 `-` 开头/控制字符/空白；带协议或路径字符时强走 URL 白名单。"""
    if not isinstance(url, str):
        raise WBError("VALIDATION", "下载目标必须是字符串")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in url):
        raise WBError("VALIDATION", "下载目标包含非法控制字符")
    text = url.strip(" ")
    if not text or text.startswith("-") or any(ch.isspace() for ch in text):
        raise WBError("VALIDATION", "下载目标格式不合法", text[:200])
    if _BARE_TARGET_RE.fullmatch(text):
        return text
    return validate_download_url(text)

# 画质 → 格式选择器（方案书 5.3.4）。
# 1080P/720P 明确要 avc1，因为剪辑软件对 hevc 支持参差；4K/1080P+ 才放开编码，
# 但导出前会统一转 H.264（Phase 3 的事）。
QUALITY_FORMATS: dict[str, str] = {
    "720P": (
        "bv*[aspect_ratio<1][width<=720][vcodec^=avc1]+ba/"
        "bv*[height<=720][vcodec^=avc1]+ba/"
        "b[aspect_ratio<1][width<=720]/b[height<=720]"
    ),
    "1080P": (
        "bv*[aspect_ratio<1][width<=1080][vcodec^=avc1]+ba/"
        "bv*[height<=1080][vcodec^=avc1]+ba/"
        "b[aspect_ratio<1][width<=1080]/b[height<=1080]"
    ),
    "1080P+": (
        "bv*[aspect_ratio<1][width<=1080]+ba/"
        "bv*[height<=1080]+ba/"
        "b[aspect_ratio<1][width<=1080]/b[height<=1080]"
    ),
    "4K": (
        "bv*[aspect_ratio<1][width<=2160]+ba/"
        "bv*[height<=2160]+ba/"
        "b[aspect_ratio<1][width<=2160]/b[height<=2160]"
    ),
}
DEFAULT_QUALITY = "1080P"

_PROGRESS_PREFIX = "download:"
_PRINT_PREFIX = "wb-meta:"

# stderr 关键词 → (错误码, 文案, msg_code)。顺序有意义：先判权限，再判地区，最后才是网络。
# YouTube 三条必须排在泛化的 login|cookies 之前——它们的 stderr 里也常带 cookies，
# 被泛化规则吞掉就只剩「需要登录」，用户不知道要换 cookies 还是关掉风控。
_FAILURE_PATTERNS: list[tuple[str, str, str, str]] = [
    (
        r"sign in to confirm (you'?re|your) not a bot|confirm you.?re not a bot|bot check",
        "AUTH_REQUIRED",
        "YouTube 要求人机校验，请在设置页配置 cookies.txt 后重试",
        "err.YT_BOT_CHECK",
    ),
    (
        r"sign in to confirm your age|age.?restricted|confirm your age",
        "AUTH_REQUIRED",
        "这个 YouTube 视频有年龄限制，需要登录的 cookies 才能下载",
        "err.YT_AGE_RESTRICTED",
    ),
    (
        r"join this channel|members.?only|private video",
        "AUTH_REQUIRED",
        "这是 YouTube 频道会员或私享视频，当前账号无权访问",
        "err.YT_PRIVATE",
    ),
    (r"大会员|premium|vip", "AUTH_REQUIRED", "这个视频需要大会员或更高权限", ""),
    (r"login|登录|cookies|SESSDATA", "AUTH_REQUIRED", "需要登录后才能下载", ""),
    (r"geo|地区|region|not available in your country", "GEO_BLOCKED", "该视频在当前地区不可用", ""),
    (r"不存在|已删除|404|not found", "NOT_FOUND", "视频不存在或已删除", ""),
    (r"412|429|rate.?limit|too many requests|风控", "RATE_LIMITED", "触发限流，请稍后再试", ""),
    (r"no space|磁盘|Errno 28", "DISK_FULL", "磁盘空间不足", ""),
    (r"timed? ?out|timeout|connection|dns|proxy|网络|SSL", "NETWORK", "网络不通或超时", ""),
]

_PERCENT = re.compile(r"(\d+(?:\.\d+)?)%")


# --------------------------------------------------------------------- 命令构造


def format_selector(quality: str) -> str:
    return QUALITY_FORMATS.get((quality or "").upper(), QUALITY_FORMATS[DEFAULT_QUALITY])


def ffmpeg_location(prefer_dir: str | os.PathLike[str] | None = None) -> str | None:
    """ffmpeg 所在目录（yt-dlp 的 ``--ffmpeg-location`` 要目录不要文件）。

    解析顺序只有一份，在 :func:`infra.ffmpeg.resolve_binary` 里：配置目录 → 内置目录
    （``WB_BUNDLED_FFMPEG_DIR``）→ PATH。这里以前自己写了一遍 ``shutil.which``，
    于是「配置里指了目录、但没进 PATH」的机器会被判成没装 ffmpeg，而设置页明明
    写着找到了——同一个问题在两处各有一份答案。
    """
    exe, _source = resolve_binary("ffmpeg", prefer_dir)
    if not exe:
        return None
    path = Path(exe)
    if not path.is_absolute():
        # which 可能只回一个裸名字（PATH 里只有相对项，或测试桩），此时 parent 是 "."，
        # 传给 yt-dlp 就成了 ``--ffmpeg-location .``——比不传更糟。
        return None
    return str(path.parent)


def build_command(
    *,
    yt_dlp_bin: str,
    url: str,
    home: str | Path,
    quality: str = DEFAULT_QUALITY,
    cookie_file: str | Path | None = None,
    proxy: str = "",
    ffmpeg_dir: str | None = None,
    single: bool = True,
) -> list[str]:
    """拼 yt-dlp 命令行。纯函数，测试直接对参数断言。"""
    safe_url = _guard_cli_url(url)
    cmd: list[str] = [
        yt_dlp_bin,
        "--newline",
        "--no-colors",
        "--no-warnings",
        "--progress-template",
        f"{_PROGRESS_PREFIX}%(progress)j",
        "--print",
        f"after_move:{_PRINT_PREFIX}%(height)s|%(format_id)s|%(filepath)s",
        "--merge-output-format",
        "mp4",
        "-f",
        format_selector(quality),
        "--paths",
        f"home:{Path(home)}",
        "--paths",
        f"temp:{Path(home) / '.tmp'}",
        "-o",
        "source.%(ext)s",
    ]
    if single:
        cmd.append("--no-playlist")
    if cookie_file:
        cmd += ["--cookies", str(cookie_file)]
    proxy_text = str(proxy or "").strip()
    if proxy_text:
        cmd += ["--proxy", proxy_text]
    if ffmpeg_dir:
        cmd += ["--ffmpeg-location", ffmpeg_dir]
    cmd += ["--", safe_url]
    return cmd


# --------------------------------------------------------------------- 进度解析


def parse_line(line: str) -> dict[str, Any] | None:
    """把一行 stdout 变成事件。不认识的返回 None（原样进日志）。"""
    text = (line or "").strip()
    if not text:
        return None

    if text.startswith(_PROGRESS_PREFIX):
        payload = text[len(_PROGRESS_PREFIX) :]
        try:
            raw = json.loads(payload)
        except ValueError:
            return None
        if not isinstance(raw, dict):
            return None
        total = raw.get("total_bytes") or raw.get("total_bytes_estimate") or 0
        done = raw.get("downloaded_bytes") or 0
        percent = (done / total * 100.0) if total else 0.0
        return {
            "type": "progress",
            "status": raw.get("status") or "downloading",
            "bytes": int(done),
            "total": int(total),
            "percent": round(min(100.0, max(0.0, percent)), 2),
            "speed": raw.get("speed"),
            "eta": raw.get("eta"),
            "fragment": raw.get("fragment_index"),
            "fragment_total": raw.get("fragment_count"),
        }

    if text.startswith(_PRINT_PREFIX):
        body = text[len(_PRINT_PREFIX) :]
        height, _, rest = body.partition("|")
        fmt_id, _, filepath = rest.partition("|")
        try:
            h = int(height)
        except ValueError:
            h = 0
        return {
            "type": "finished",
            "height": h,
            "format_id": fmt_id,
            "path": filepath,
        }

    # FFmpeg 合并阶段会打这种行，保留一个粗粒度进度，免得 100% 之后界面像卡死
    if "[Merger]" in text or "Merging formats" in text:
        return {"type": "merging"}
    match = _PERCENT.search(text)
    if match and "download" in text.lower():
        return {"type": "progress", "percent": float(match.group(1))}
    return None


def classify_failure(text: str) -> WBError:
    """把 yt-dlp 的失败输出翻成带码的错误。认不出的就是 PROCESS_FAILED。"""
    detail = (text or "").strip()
    tail = "\n".join(detail.splitlines()[-50:])
    for pattern, code, message, msg_code in _FAILURE_PATTERNS:
        if re.search(pattern, tail, re.IGNORECASE):
            return WBError(
                code,
                message,
                tail[-4000:],
                retryable=code in {"NETWORK", "RATE_LIMITED", "PROCESS_FAILED"},
                msg_code=msg_code,
            )
    return WBError("PROCESS_FAILED", "yt-dlp 执行失败", tail[-4000:], retryable=True)


# --------------------------------------------------------------------- 进程管理


def kill_tree(pid: int) -> None:
    """杀进程树。Windows 用 taskkill /T；其他平台退化成 killpg。

    单独抽出来是为了能被测试替换掉——否则测"取消"就得真的起一个进程。
    """
    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
                timeout=10,
            )
        except (OSError, subprocess.TimeoutExpired):
            pass
        return
    try:
        os.killpg(os.getpgid(pid), 15)
    except OSError:
        pass


def cleanup_partials(directory: str | Path) -> list[Path]:
    """删掉 ``.part`` / ``.ytdl`` 残留。取消后目录必须看起来像没下过。"""
    root = Path(directory)
    removed: list[Path] = []
    if not root.exists():
        return removed
    for pattern in ("*.part", "*.ytdl", "*.part-Frag*"):
        for path in root.rglob(pattern):
            try:
                path.unlink()
                removed.append(path)
            except OSError:
                pass
    tmp = root / ".tmp"
    if tmp.is_dir():
        for path in tmp.rglob("*"):
            if path.is_file():
                try:
                    path.unlink()
                    removed.append(path)
                except OSError:
                    pass
    return removed


def ensure_disk(path: str | Path, need_bytes: int) -> None:
    """磁盘守卫（P1-06）。实现收口在 ``infra/files.ensure_free_space``。"""
    if not need_bytes:
        return
    from ..infra.files import ensure_free_space

    ensure_free_space(path, need_bytes)


# --------------------------------------------------------------------- 下载


@dataclass
class DownloadResult:
    path: Path
    height: int = 0
    format_id: str = ""
    quality_requested: str = DEFAULT_QUALITY
    elapsed_s: float = 0.0
    events: int = 0
    stderr_tail: str = ""

    @property
    def quality_actual(self) -> str:
        """把实际高度翻回人话。yt-dlp 给的是数字，界面要的是 720P/1080P。"""
        if not self.height:
            return ""
        for label, nominal in (
            ("4K", 2160),
            ("1440P", 1440),
            ("1080P", 1080),
            ("720P", 720),
            ("480P", 480),
            ("360P", 360),
        ):
            # B 站偶尔给 1078/1035 这种数，允许 ±3% 的邻近误差，但 1234 不能被说成 1080P
            if abs(self.height - nominal) <= max(8, nominal * 0.03):
                return label
        return f"{self.height}P"


Runner = Callable[..., tuple[int, str]]


# ------------------------------------------------------------- BBDown 兜底（P1-08）


BBDOWN_NAMES = ("BBDown.exe", "BBDown")
BACKENDS = ("ytdlp", "bbdown")


def _bbdown_candidates(
    configured: str | Path | None = None, *, managed_dir: str | Path | None = None
) -> list[Path]:
    """BBDown 的可能位置，按可信度排序。

    配置路径 > 托管目录 tools/bbdown > PATH > 项目 tools/ 与当前目录。只找文件。
    """
    out: list[Path] = []
    seen: set[str] = set()

    def push(value: str | Path | None) -> None:
        if not value:
            return
        path = Path(value).expanduser()
        key = str(path).lower()
        if key in seen:
            return
        seen.add(key)
        out.append(path)

    from .bbdown_installer import managed_bbdown_dir

    push(configured)
    managed_root = managed_bbdown_dir(managed_dir)
    for name in BBDOWN_NAMES:
        push(managed_root / name)
    for name in BBDOWN_NAMES:
        found = shutil.which(name)
        if found:
            push(found)
    tools = Path(__file__).resolve().parent.parent.parent / "tools"
    for name in BBDOWN_NAMES:
        push(tools / name)
        push(Path.cwd() / name)
    return out


def ytdlp_info(configured: str | Path | None = None) -> dict[str, Any]:
    """yt-dlp 的探测结果，形状与 :func:`bbdown_info` 对齐；状态查询永不抛。"""
    module = _module_available("yt_dlp")
    try:
        path = find_ytdlp(configured)
    except WBError as exc:
        return {
            "found": False,
            "path": str(configured or ""),
            "name": "",
            "module": module,
            "configured": str(configured or ""),
            "hint": exc.message,
        }
    found = bool(path) or module
    return {
        "found": found,
        "path": path,
        "name": Path(path).name if path else ("yt_dlp（模块）" if module else ""),
        "module": module,
        "configured": str(configured or ""),
        "hint": ""
        if found
        else "缺少 yt-dlp：pip install yt-dlp，或把 yt-dlp.exe 放进 tools/ 目录",
    }


def find_ytdlp(configured: str | Path | None = None) -> str:
    """找到可用的 yt-dlp 启动命令；配置了显式路径但不存在时直接抛 DEPENDENCY_MISSING。"""
    raw = str(configured or "").strip()
    if raw:
        expanded = os.path.expanduser(os.path.expandvars(raw))
        candidate = Path(expanded)
        try:
            usable = candidate.is_file()
        except OSError:
            usable = False
        if not usable:
            raise WBError(
                "DEPENDENCY_MISSING",
                f"找不到配置指定的 yt-dlp：{raw}",
                f"展开后：{expanded}\n请改 download.yt_dlp_path，或留空改用自动探测",
            )
        return str(candidate)
    path = shutil.which("yt-dlp") or shutil.which("yt_dlp") or ""
    if path:
        return path
    if getattr(sys, "frozen", False):
        return f"{sys.executable} --ytdlp"
    if _module_available("yt_dlp"):
        return f"{sys.executable} -m yt_dlp"
    return ""


MODULE_LAUNCH_SUFFIXES: tuple[tuple[str, list[str]], ...] = (
    (" -m yt_dlp", ["-m", "yt_dlp"]),
    (" --ytdlp", ["--ytdlp"]),
)


def ytdlp_argv(binary: str) -> list[str]:
    """把 find_ytdlp 返回值拆成 argv（带空格 exe 路径原样保留，仅拆分模块启动后缀）。"""
    text = str(binary or "").strip()
    if not text:
        return []
    try:
        if Path(text).is_file():
            return [text]
    except OSError:
        pass
    for suffix, tail in MODULE_LAUNCH_SUFFIXES:
        if not text.endswith(suffix):
            continue
        head = text[: -len(suffix)].strip()
        if len(head) >= 2 and head[0] == head[-1] and head[0] in {'"', "'"}:
            head = head[1:-1].strip()
        if head:
            return [head, *tail]
    return text.split()


def find_bbdown(
    configured: str | Path | None = None, *, managed_dir: str | Path | None = None
) -> str:
    """找到可用的 BBDown，找不到返回空串。**不抛异常**——探测不该让界面报错。"""
    for path in _bbdown_candidates(configured, managed_dir=managed_dir):
        try:
            if path.is_file():
                return str(path)
        except OSError:
            continue
    return ""


def bbdown_info(
    configured: str | Path | None = None, *, managed_dir: str | Path | None = None
) -> dict[str, Any]:
    """给设置页和 ``download.backends`` 用的探测结果。"""
    path = find_bbdown(configured, managed_dir=managed_dir)
    return {
        "found": bool(path),
        "path": path,
        "name": Path(path).name if path else "",
        "configured": str(configured or ""),
        "hint": ""
        if path
        else "未检测到 BBDown：请在「设置 → 下载与网络」一键下载安装，或手动选择本地可执行文件",
    }


def build_bbdown_command(
    *,
    binary: str,
    url: str,
    home: str | Path,
    quality: str = DEFAULT_QUALITY,
    cookie_file: str | Path | None = None,
    extra_args: str = "",
) -> list[str]:
    """组装 BBDown 命令行。"""
    safe_url = _guard_cli_url(url)
    argv: list[str] = [binary, safe_url, "--work-dir", str(Path(home))]
    quality_key = str(quality or "").strip().upper()
    if quality_key in {"720P", "1080P", "1080P+", "4K"}:
        argv += ["-q", quality_key]
    if cookie_file:
        argv += ["--cookie", str(cookie_file)]
    extra = str(extra_args or "").strip()
    if extra:
        argv += shlex.split(extra, posix=False)
    return argv


def parse_bbdown_line(raw: str) -> dict[str, Any] | None:
    """从 BBDown 的一行输出里抽进度。

    BBDown 的进度长这样：``[进度] 12.5% (1.2 MB/9.4 MB)``，而且刷新很密。
    只认带百分号的下载行，其余当天日志丢掉——免得把"正在解析"读成 0%。
    """
    text = (raw or "").strip()
    if not text or "%" not in text:
        return None
    match = _PERCENT.search(text)
    if not match:
        return None
    try:
        percent = float(match.group(1))
    except ValueError:
        return None
    return {"type": "progress", "percent": max(0.0, min(100.0, percent)), "raw": text}


def _bbdown_output(home: Path) -> Path | None:
    """BBDown 落的文件名取决于视频标题，取最新的那个视频文件。"""
    best: Path | None = None
    best_time = -1.0
    for pattern in ("*.mp4", "*.mkv", "*.flv"):
        for path in home.glob(pattern):
            if path.suffix == ".part":
                continue
            try:
                stamp = path.stat().st_mtime
            except OSError:
                continue
            if stamp > best_time:
                best, best_time = path, stamp
    return best


def _normalize_bbdown_output(home: Path, produced: Path | None) -> Path | None:
    """把 BBDown 的产物统一成 ``home/source.<ext>``——两个后端共用的**暂存名**。

    改名只在这里做一次，失败就原样返回，不因为一个文件名判下载失败。

    下游真正按这个名字找文件的只有四处：``layout.SOURCE_STAGING``、本文件的 ``-o``、
    ``_bbdown_output`` 与这里的兜底 glob。真实消费者读的是数据库里的路径，所以源文件
    随后被 ``layout.finalize_source`` 改成视频标题不会波及它们。
    """
    if produced is None or not produced.exists():
        return produced
    if produced.stem == "source" and produced.parent == home:
        return produced
    target = home / f"source{produced.suffix.lower()}"
    try:
        if target.exists():
            target.unlink()
        produced.replace(target)
    except OSError:
        return produced
    return target


def _resolve_bbdown(bbdown_bin: str | Path | None, *, managed_dir: str | Path | None = None) -> str:
    binary = find_bbdown(bbdown_bin, managed_dir=managed_dir)
    if not binary:
        raise WBError(
            "DEPENDENCY_MISSING",
            "未检测到 BBDown：请在「设置 → 下载与网络」一键下载安装，或手动选择本地可执行文件",
        )
    return binary


def _default_runner(
    cmd: list[str],
    cwd: str | None,
    on_line: Callable[[str], None],
    cancel: Callable[[], bool],
    on_proc: Callable[[Any], None] | None = None,
) -> tuple[int, str]:
    return default_runner(cmd, cwd, on_line, cancel, on_proc, kill_tree_fn=kill_tree)


def download(
    *,
    url: str,
    home: str | Path,
    quality: str = DEFAULT_QUALITY,
    yt_dlp_bin: str | None = None,
    yt_dlp_path: str = "",
    cookie_file: str | Path | None = None,
    proxy: str = "",
    ffmpeg_dir: str | None = None,
    on_event: Callable[[dict[str, Any]], None] | None = None,
    cancel: Callable[[], bool] = lambda: False,
    need_bytes: int = 0,
    runner: Runner | None = None,
    backend: str = "ytdlp",
    bbdown_bin: str | None = None,
    bbdown_args: str = "",
    bbdown_managed_dir: str | Path | None = None,
    on_proc: Callable[[Any], None] | None = None,
) -> DownloadResult:
    """下载一集到 ``home/source.<ext>``（暂存名）；取消时杀进程树、清 .part 并抛 CANCELED。"""
    home_path = Path(home)
    home_path.mkdir(parents=True, exist_ok=True)

    chosen = str(backend or "ytdlp").strip().lower()
    if chosen not in BACKENDS:
        raise WBError("VALIDATION", "下载后端只能是 ytdlp 或 bbdown", chosen)

    ensure_disk(home_path, need_bytes)

    if chosen == "bbdown":
        # 兜底后端：只在用户明确要求时走这里，绝不自动切换（P1-08 的验收口径）。
        bbdown = _resolve_bbdown(bbdown_bin, managed_dir=bbdown_managed_dir)
        argv = build_bbdown_command(
            binary=bbdown,
            url=url,
            home=home_path,
            quality=quality,
            cookie_file=cookie_file,
            extra_args=bbdown_args,
        )
    else:
        prefix: list[str] = []
        # 用户配了 download.yt_dlp_path 就以它为准，走 find_ytdlp 的严格解析：
        # 那个路径不在文件系统上时它会抛 DEPENDENCY_MISSING，任务带着清晰原因失败。
        # **只有非空时才调**——留空必须保持下面这条历史形态（打包态的 --ytdlp 分支
        # 依赖 `not binary` 才进得去）。
        configured_path = str(yt_dlp_path or "").strip()
        binary = (
            yt_dlp_bin
            or (find_ytdlp(configured_path) if configured_path else None)
            or shutil.which("yt-dlp")
            or shutil.which("yt_dlp")
        )
        if not binary:
            # 用模块方式跑，省得用户还要单独装 CLI
            if getattr(sys, "frozen", False):
                # 打包态没有 python.exe：`sys.executable -m yt_dlp` 会把主程序
                # 自己再拉起来一次（窗口一闪、yt-dlp 压根没跑），改走 `--ytdlp` 入口。
                prefix = [sys.executable, "--ytdlp"]
                binary = prefix[0]
            elif _module_available("yt_dlp"):
                # 与上面 --ytdlp 分支同构：前缀拆成列表，绝不拼一个带空格的字符串
                # 再交给下游 .split() —— 解释器路径自己就可能带空格（Program Files）。
                prefix = [sys.executable, "-m", "yt_dlp"]
                binary = prefix[0]
            else:
                raise WBError(
                    "DEPENDENCY_MISSING",
                    "缺少 yt-dlp：装一下再来（pip install yt-dlp，或把 yt-dlp.exe 放到工具目录）",
                )
        cmd = build_command(
            yt_dlp_bin=binary,
            url=url,
            home=home_path,
            quality=quality,
            cookie_file=cookie_file,
            proxy=proxy,
            ffmpeg_dir=ffmpeg_dir or ffmpeg_location(),
        )
        if prefix:
            # 模块启动串（打包态 --ytdlp / 开发态 -m yt_dlp）：前缀在解析阶段就拆好了，
            # 直接接 yt-dlp 自己的参数。
            argv = [*prefix, *cmd[1:]]
        else:
            # 真实 exe 路径原样保留一截。**绝不按空格拆**：Program Files 下的路径会被
            # 截成两段，Popen 直接找不到程序。拆法只有 ytdlp_argv 一份实现。
            argv = [*ytdlp_argv(cmd[0]), *cmd[1:]]

    emit = on_event or (lambda _e: None)
    started = time.time()
    events = 0
    finished: dict[str, Any] | None = None

    def handle(line: str) -> None:
        nonlocal events, finished
        if chosen == "bbdown":
            progress = parse_bbdown_line(line)
            if progress is None:
                return
            events += 1
            emit(progress)
            return
        event = parse_line(line)
        if event is None:
            return
        events += 1
        if event.get("type") == "finished":
            finished = event
            return
        if event.get("type") == "progress":
            emit(event)

    if runner is None:
        code, output = _default_runner(
            argv, str(home_path), handle, cancel, on_proc=on_proc
        )
    else:
        code, output = runner(argv, str(home_path), handle, cancel)

    if code == -2 or (cancel() and code != 0):
        cleanup_partials(home_path)
        raise WBError("CANCELED", "下载已取消", str(home_path))

    if code != 0:
        raise classify_failure(output)

    if finished is None:
        # 注入的 runner / 日志重放只给整段文本，那就从文本里捞最后一条元信息
        for raw in reversed((output or "").splitlines()):
            event = parse_line(raw)
            if event and event.get("type") == "finished":
                finished = event
                break

    produced = Path(finished["path"]) if finished and finished.get("path") else None
    if chosen == "bbdown":
        if produced is None or not produced.exists():
            produced = _bbdown_output(home_path)
        produced = _normalize_bbdown_output(home_path, produced)
    if produced is None or not produced.exists():
        # yt-dlp 有时不给 print（老版本），退化成"目录里最大的 mp4"
        candidates = sorted(
            home_path.glob("source.*"), key=lambda p: p.stat().st_size, reverse=True
        )
        produced = candidates[0] if candidates else None
    if produced is None or not produced.exists():
        raise WBError("PROCESS_FAILED", "下载结束但没找到产物文件", output[-2000:])

    emit({"type": "progress", "percent": 100.0, "status": "finished"})
    return DownloadResult(
        path=produced,
        height=int(finished.get("height") or 0) if finished else 0,
        format_id=str(finished.get("format_id") or "") if finished else "",
        quality_requested=quality,
        elapsed_s=round(time.time() - started, 2),
        events=events,
        stderr_tail=output[-4000:],
    )


def _module_available(name: str) -> bool:
    from importlib.util import find_spec

    return find_spec(name) is not None


def iter_events(result: DownloadResult) -> Iterable[dict[str, Any]]:
    """给 job 层用的小工具：把结果摊成事件序列（便于统一落日志）。"""
    yield {"type": "progress", "percent": 100.0}
    yield {
        "type": "done",
        "path": str(result.path),
        "quality_actual": result.quality_actual,
        "quality_requested": result.quality_requested,
        "format_id": result.format_id,
        "elapsed_s": result.elapsed_s,
    }
