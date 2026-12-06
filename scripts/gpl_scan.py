#!/usr/bin/env python
"""零 GPL 扫描器（Phase 2 / S3）。

## 它守的是什么

S3 的发行包必须是**零 GPL**：LGPL 版 FFmpeg 可以随包分发（动态/静态链接的 LGPL 组件），
GPL 版不行。历史上真的混进来过：PyAV 的 wheel 把 `libx264-165-*.dll`（2,267,648 B）
与 `libx265-*.dll`（12,830,720 B）一起塞进 `_internal/av.libs/`，gate-runner v1 实测
`scanned=4080 hits=158`。人眼在一棵 4000 文件的树里看不出这两颗雷，所以要有脚本。

## 四条判据（v2，逐条都是踩出来的）

1. **名字 token 只对二进制扩展名生效。**
   `x264` / `x265` / `libxvid` / `gpl` 这四个子串只查 `.dll .exe .so .pyd .lib .a .node .dylib`。
   为什么：`yt_dlp/extractor/tarangplus.py`（9,018 B）文件名里带 `n-gpl`（`tarangplus` 的
   `n` + `gpl`），v1 把它当成 GPL 二进制报了出来。它是纯 Python 提取器，与许可无关。

2. **路径 token 对所有文件生效。**
   `av.libs` / `/av/` / `WebView2Loader` / `Python.Runtime` 这几个是**目录或文件名**，
   一旦出现在路径里就是整类依赖进来了，不看扩展名。
   **故意不用裸 `av`**：LGPL FFmpeg 的合法组件就叫 `libavcodec` / `libavformat` /
   `libavutil`，裸 `av` 会把它们全部误判。同理 `python.runtime` 后面必须跟非字母数字
   （否则 `python.runtimeconfig.json` 这种也会中）。

3. **文件名里含 `lgpl` 的一律放行。**
   `ffmpeg-n9.1-10-g918444b930-win64-lgpl-9.1/bin/ffmpeg.exe` 就是 LGPL 版，正是我们要的。
   判据顺序上必须先判这一条再判 token，否则第 1 条会把 `lgpl` 自己的 `gpl` 子串吃掉。

4. **内容扫描只对二进制扩展名做。**
   找 `GNU General Public License` 与 `--enable-gpl`。为什么必须限扩展名：现读
   `desktop/sidecar/_internal` 下有 **4 个纯文本**合法携带这两个串——
   `cv2/LICENSE-3RD-PARTY.txt`、`onnxruntime/ThirdPartyNotices.txt`、
   `opencv_python_headless-*.dist-info/LICENSE-3RD-PARTY.txt`、`numpy-*.dist-info/licenses/LICENSE.txt`
   —— 它们是在**列出**第三方许可，不是在声称自己是 GPL。放开扩展名就是 4 条假阳性。
   另外 LGPL 版 ffmpeg 的 `-L` 文本是 `GNU **Lesser** General Public License`，
   **不包含** `GNU General Public License`（中间隔着 `Lesser `），所以不会被误判。

## 怎么用

    from gpl_scan import scan_for_gpl          # 可复用公开函数
    findings = scan_for_gpl(Path("desktop/release/win-unpacked"))

    python scripts/gpl_scan.py                       # 扫默认几个落点
    python scripts/gpl_scan.py --root X              # 换根目录（测试用）
    python scripts/gpl_scan.py --root X --list       # 列出每一条命中
    python scripts/gpl_scan.py --ffmpeg-dir Y        # 额外跑一遍 LGPL 执行探针

`scripts/` 不是包（没有 `__init__.py`），所以 `build_desktop_release.py` 用
**同目录 `sys.path.insert` + 普通 `import`** 取它，与 `check_colors.py` 同一形状。
**不要给 scripts/ 加 `__init__.py`** —— 那会改变 ruff 与既有脚本看到的语义。

退出码：0 干净，1 有命中，2 参数/路径错。

## 计数口径：`hits` 是「命中条数」，不是「文件数」

一个文件可以命中多条：`_internal/av.libs/libx264-165-*.dll` 同时满足
「文件名含 x264」（`bin_name`）与「路径含 av.libs」（`path_token`），算 **2 条**。
所以 CLI 那行 `FAIL：扫了 N 个文件，M 个文件命中 K 条` 里 `M != K` 是正常的。

对账时的实测读数（同一份 S1 旧 sidecar）：

| 扫描根 | 文件数 | 命中条数 | 分类 |
|---|---|---|---|
| `desktop/sidecar` | 2002 | 81 | bin_name=2, path_token=79 |
| `desktop/release/win-unpacked` | 4080 | 158 | 约等于上面 ×2（win-unpacked 里 sidecar 出现两份） |

gate-runner S1 基线 `scanned=4080 hits=158`（`PATH_TOKEN=154` + `BIN_NAME_TOKEN=4`）
就是第二行那个口径：4 = x264/x265 各一份 × sidecar 两份。**拿 81 去对 158 会以为少了一半，
其实是扫描根不同。**
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

#: 二进制扩展名。只有这些后缀才做「按名字查 token」与「读内容找许可串」。
BINARY_EXTS = frozenset({".dll", ".exe", ".so", ".pyd", ".lib", ".a", ".node", ".dylib"})

#: 名字 token：命中条件是**文件名**（不含目录）里出现这些子串，且扩展名属于 BINARY_EXTS。
BINARY_NAME_TOKENS = ("x264", "x265", "libxvid", "gpl")

#: 路径 token：对**所有文件**生效，匹配归一化后的相对路径（前后各补一个 `/`）。
#: 带 `/` 的是目录名，不带的是文件名片段（后面必须跟非字母数字，见 _path_token_hit）。
PATH_TOKENS = ("/av.libs/", "/av/", "webview2loader", "python.runtime")

#: 内容 token：只对二进制扩展名读字节。`--enable-gpl` 是 FFmpeg 的编译开关，
#: 出现在二进制里就等于这份 ffmpeg 是 GPL 构建。
CONTENT_TOKENS = (b"GNU General Public License", b"--enable-gpl")

#: `ffmpeg -encoders` 表格行的形状：一个空格 + 类型字符（V/A/S）+ 5 位能力位 + 空格 + 名字。
#: 实测一行长这样（`ffmpeg -encoders` 第 11 行起）：
#:     ' V....D a64multi             Multicolor charset for Commodore 64 (codec a64_multi)'
_ENCODER_ROW_RE = re.compile(r"^\s+[VAS][.\w]{5}\s+(\S+)")

#: 遍历时整棵跳过的目录名（构建缓存与 VCS，不是产品面）。
SKIP_DIR_NAMES = frozenset(
    {".git", "node_modules", "__pycache__", ".venv", ".mypy_cache", ".pytest_cache"}
)

#: 分块读的大小与块间重叠。重叠是为了让跨块边界的 token 也能命中：
#: `--enable-gpl` 13 字节、`GNU General Public License` 26 字节，64 足够且几乎不花时间。
_CHUNK = 1 << 20
_OVERLAP = 64


@dataclass(frozen=True)
class Finding:
    """一条命中。`kind` 是命中理由的分类，一条文件可以同时命中多类。"""

    path: Path
    rel: str
    kind: str  # "bin_name" | "path_token" | "content"
    detail: str

    def __str__(self) -> str:
        return f"{self.rel}  [{self.kind}]  {self.detail}"


def iter_files(root: Path):
    """按稳定顺序遍历 root 下的文件（跳过 SKIP_DIR_NAMES）。"""
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIR_NAMES)
        for name in sorted(filenames):
            yield Path(dirpath) / name


def _norm_rel(root: Path, path: Path) -> str:
    """相对 root 的 posix 小写路径，前后各补一个 `/`，便于做带分隔符的 token 匹配。"""
    try:
        rel = path.relative_to(root)
    except ValueError:
        rel = path
    return "/" + rel.as_posix().lower() + "/"


def _path_token_hit(norm_path: str, token: str) -> bool:
    """路径 token 命中判定。

    以 `/` 结尾的 token（目录名）直接子串匹配；否则要求 token 后面跟的不是字母数字，
    这样 `python.runtime` 命中 `python.runtime.dll` 但放过 `python.runtimeconfig.json`。
    """
    if token.endswith("/"):
        return token in norm_path
    start = norm_path.find(token)
    while start != -1:
        end = start + len(token)
        if end >= len(norm_path) or not norm_path[end].isalnum():
            return True
        start = norm_path.find(token, start + 1)
    return False


def _content_hits(path: Path) -> list[str]:
    """在二进制文件里找 CONTENT_TOKENS，分块读并留重叠。返回命中的 token 文本。"""
    found: list[str] = []
    pending = b""
    try:
        with open(path, "rb") as fh:
            while True:
                block = fh.read(_CHUNK)
                if not block:
                    break
                buf = pending + block
                for token in CONTENT_TOKENS:
                    if token in buf and token.decode("ascii") not in found:
                        found.append(token.decode("ascii"))
                if len(found) == len(CONTENT_TOKENS):
                    break
                pending = buf[-_OVERLAP:]
    except OSError:
        return found
    return found


def scan_for_gpl(root: Path) -> list[Finding]:
    """扫一棵目录树，返回全部 GPL 命中（空列表＝干净）。

    这是唯一的公开入口：`scripts/build_desktop_release.py`、
    `scripts/accept_desktop_package.py` 与 `tests/wb/test_gpl_scanner.py` 都调它，
    判据只在这里写一份。`root` 不存在时返回空列表——调用方要自己先判存在性，
    因为「目录不在」和「目录干净」是两件事，不该被这个函数混成一个。
    """
    root = Path(root)
    if not root.is_dir():
        return []

    findings: list[Finding] = []
    for path in iter_files(root):
        name_low = path.name.lower()
        norm = _norm_rel(root, path)
        try:
            rel = path.relative_to(root).as_posix()
        except ValueError:
            rel = path.as_posix()

        # 判据 3 优先：文件名含 lgpl 的一律放行（LGPL 版 ffmpeg 就靠这条活着）。
        if "lgpl" in name_low:
            continue

        is_binary = path.suffix.lower() in BINARY_EXTS

        # 判据 1：名字 token 只对二进制扩展名生效。
        if is_binary:
            for token in BINARY_NAME_TOKENS:
                if token in name_low:
                    findings.append(Finding(path, rel, "bin_name", f"文件名含 {token!r}"))
                    break

        # 判据 2：路径 token 对所有文件生效。
        for token in PATH_TOKENS:
            if _path_token_hit(norm, token):
                findings.append(Finding(path, rel, "path_token", f"路径含 {token!r}"))

        # 判据 4：内容扫描只对二进制扩展名做。
        if is_binary:
            for token in _content_hits(path):
                findings.append(Finding(path, rel, "content", f"二进制内含 {token!r}"))

    return findings


# ============================================================ LGPL 执行探针


@dataclass(frozen=True)
class LgplProbe:
    """LGPL FFmpeg 执行探针的结果。`ok` 为真时三份读数都合规。"""

    ok: bool
    ffmpeg: str
    license_has_lesser: bool
    version_has_enable_gpl: bool
    encoders_have_x26x: bool
    detail: str

    def __str__(self) -> str:
        return (
            f"{self.ffmpeg}: ok={self.ok} "
            f"lesser={self.license_has_lesser} "
            f"enable_gpl={self.version_has_enable_gpl} "
            f"x26x_encoders={self.encoders_have_x26x}  {self.detail}"
        )


def _encoder_names(encoders_text: str) -> list[str]:
    """从 `ffmpeg -encoders` 的输出里取出编码器**名字**。

    输出形状是固定宽度的表：

        Encoders:
         V..... = Video
         ...
         ------
         V....D libx264              H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (codec h264)

    分隔线之前是图例（`= Video` 那一行如果直接按名字解析会得到一个 `=`），
    所以只从**最后一条全横线之后**开始取行；每行的前 6 个字符是类型 + 能力位。
    """
    lines = encoders_text.splitlines()
    start = 0
    for index, line in enumerate(lines):
        stripped = line.strip()
        # 分隔线只有 6 个横线（` ------`），别拿长度当条件——长度一卡就一条都认不出来，
        # 于是图例行 ` V..... = Video` 会被当成一个叫 `=` 的编码器混进来（实测踩过）。
        if len(stripped) >= 3 and set(stripped) == {"-"}:
            start = index + 1
    names: list[str] = []
    for line in lines[start:]:
        match = _ENCODER_ROW_RE.match(line)
        if match and match.group(1)[0].isalnum():
            names.append(match.group(1))
    return names


def probe_lgpl_ffmpeg(ffmpeg_exe: Path, *, timeout: int = 60) -> LgplProbe:
    """跑三条真命令判一份 ffmpeg.exe 是不是 LGPL 构建。

    三条缺一不可，而且**不能**用 `--enable-lgpl` 字面量当判据：BtbN 的 LGPL 构建根本
    不打印它（S1 实测 `any_lgpl_substring=False`）。真正站得住的是：

    1. `ffmpeg -L` 的输出含 `GNU Lesser General Public License`；
    2. `ffmpeg -version` 的配置行**不含** `--enable-gpl`；
    3. `ffmpeg -encoders` **不含** `libx264` / `libx265` 两个编码器。

    这个函数是**唯一**的 LGPL 判据实现：`--ffmpeg-dir` 复用分支、下载分支、以及同步到
    `desktop/ffmpeg/bin/` 之后的复核，三处都调它，不各写一份。

    ## 第 3 条最容易写错：不能对 `-encoders` 输出做裸子串匹配

    `ffmpeg -encoders` 的输出**末尾带着 configuration 行**，而 LGPL 构建在那里逐字写着
    `--disable-libx264 --disable-libx265`。于是：

        判据写成 `"libx264" in encoders_text`
        ⇒ 一份**明确禁用**了 x264 的 LGPL 构建，被判成"含 x264"
        ⇒ **越合规的包越会被判红**，这是最坏的一类假红：它专门冤枉唯一正确的那份。

    实测（S1 缓存里那份 BtbN LGPL `ffmpeg.exe`，`-encoders` 输出 16,304 字符）：
    整段里 `x264` 只出现在 `--disable-libx264` 这个标志上，编码器表格里一个都没有。
    第一版就是这么写的，真跑当场 `ok=False … -encoders 里有 libx264 或 libx265`。

    正解：**只解析编码器表格的名字列**（`_encoder_names()`，见那里对图例行与分隔线的注释），
    然后做集合交：`names & {"libx264", "libx265"}`。
    现读实测：`_encoder_names()` → 230 个名字，`x26x=[]`，configuration 行不在其中。

    改这个函数的人请先读这段，再动手。
    """
    ffmpeg_exe = Path(ffmpeg_exe)
    if not ffmpeg_exe.is_file():
        return LgplProbe(False, str(ffmpeg_exe), False, False, False, "文件不存在")

    def _run(args: list[str]) -> str:
        proc = subprocess.run(
            [str(ffmpeg_exe), *args],
            capture_output=True,
            timeout=timeout,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        blob = (proc.stdout or b"") + (proc.stderr or b"")
        return blob.decode("utf-8", errors="replace")

    try:
        license_text = _run(["-L"])
        version_text = _run(["-version"])
        encoders_text = _run(["-encoders"])
    except (OSError, subprocess.SubprocessError) as exc:  # pragma: no cover - 环境问题
        return LgplProbe(False, str(ffmpeg_exe), False, False, False, f"跑不起来：{exc}")

    return _lgpl_verdict(str(ffmpeg_exe), license_text, version_text, encoders_text)


def _lgpl_verdict(
    label: str, license_text: str, version_text: str, encoders_text: str
) -> LgplProbe:
    """三条读数的纯判定（不碰进程，便于用合成文本钉住判据本身）。"""
    has_lesser = "GNU Lesser General Public License" in license_text
    has_enable_gpl = "--enable-gpl" in version_text
    # 必须只看编码器表格里的**名字**，不能对整段输出做子串匹配：
    # `-encoders` 的输出末尾还带着 configuration 行，而 LGPL 构建那里逐字写着
    # `--disable-libx264 --disable-libx265` —— 裸子串匹配会把「明确禁用」读成「存在」。
    # 实测（S1 缓存里那份 ffmpeg.exe）：整段 16,304 字符里 x264 只出现在 disable 标志上，
    # 编码器表里一个都没有。这一条踩过：第一版写成 `"libx264" in encoders_text`，
    # 对真 LGPL 包直接判红。
    names = {name.lower() for name in _encoder_names(encoders_text)}
    has_x26x = bool(names & {"libx264", "libx265"})

    ok = has_lesser and not has_enable_gpl and not has_x26x
    if ok:
        detail = "三读数全过（Lesser 在、--enable-gpl 不在、x264/x265 编码器不在）"
    else:
        problems = []
        if not has_lesser:
            problems.append("-L 里没有 'GNU Lesser General Public License'")
        if has_enable_gpl:
            problems.append("-version 里有 --enable-gpl")
        if has_x26x:
            problems.append("-encoders 里有 libx264 或 libx265")
        detail = "；".join(problems)
    return LgplProbe(ok, label, has_lesser, has_enable_gpl, has_x26x, detail)


# ============================================================ CLI

#: 默认扫描落点（相对仓库根）。`desktop/release/win-unpacked` 与 `desktop/sidecar`
#: 是构建残留，干净检出时不在——不存在就跳过，不算错。
DEFAULT_TARGETS = (
    "desktop/ffmpeg",
    "desktop/sidecar",
    "desktop/release/win-unpacked",
)


def _repo_root() -> Path:
    return Path(__file__).resolve().parent.parent


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="扫描发行包里的 GPL 二进制")
    parser.add_argument(
        "--root",
        action="append",
        default=None,
        help=f"要扫描的目录，可重复；默认 {' / '.join(DEFAULT_TARGETS)}",
    )
    parser.add_argument("--list", action="store_true", help="列出每一条命中")
    parser.add_argument(
        "--ffmpeg-dir",
        default=None,
        help=(
            "额外对这份目录里的 ffmpeg.exe 跑 LGPL 执行探针。"
            "注意这是**附加**探针，不改变 --root 的扫描范围："
            "默认 --root 含 desktop/sidecar（旧产物有 GPL 命中），"
            "所以想单独证明「LGPL 探针通过」必须同时传 --root <ffmpeg bin>，否则永远 exit 1。"
        ),
    )
    args = parser.parse_args(argv)

    repo = _repo_root()
    roots = [Path(p) for p in (args.root or [str(repo / t) for t in DEFAULT_TARGETS])]

    scanned = 0
    findings: list[Finding] = []
    missing: list[str] = []
    for root in roots:
        if not root.is_dir():
            missing.append(str(root))
            continue
        scanned += sum(1 for _ in iter_files(root))
        findings.extend(scan_for_gpl(root))

    if not roots or all(not r.is_dir() for r in roots):
        print(f"[gpl_scan] 一个可扫的目录都没有：{missing}", file=sys.stderr)
        return 2

    probe_line = ""
    if args.ffmpeg_dir:
        probe = probe_lgpl_ffmpeg(Path(args.ffmpeg_dir) / "ffmpeg.exe")
        probe_line = f"  LGPL 探针：{probe}"
        if not probe.ok:
            print(f"[gpl_scan] LGPL 探针不过：{probe}", file=sys.stderr)
            return 1

    if missing:
        print(f"[gpl_scan] 跳过不存在的落点：{missing}", file=sys.stderr)

    if not findings:
        print(f"[gpl_scan] OK：扫了 {scanned} 个文件，零 GPL 命中{probe_line}")
        return 0

    kinds: dict[str, int] = {}
    for f in findings:
        kinds[f.kind] = kinds.get(f.kind, 0) + 1
    summary = ", ".join(f"{k}={v}" for k, v in sorted(kinds.items()))
    files = len({f.rel for f in findings})
    print(
        f"[gpl_scan] FAIL：扫了 {scanned} 个文件，{files} 个文件命中 {len(findings)} 条（{summary}）"
        f"{probe_line}",
        file=sys.stderr,
    )
    shown = findings if args.list else findings[:40]
    for f in shown:
        print(f"  {f}", file=sys.stderr)
    if not args.list and len(findings) > 40:
        print(f"  …还有 {len(findings) - 40} 条（--list 看全部）", file=sys.stderr)
    print("[gpl_scan] 发行包不许带 GPL 二进制；PyAV 整棵 av.libs 必须剔除", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
