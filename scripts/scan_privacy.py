#!/usr/bin/env python3
"""防回流隐私门禁：扫描仓库里被跟踪的文本文件，命中个人/内部痕迹即失败。

Phase 4 S1 落地（依据 `docs/decisions-oss-roadmap-phase4.md` 的 D1 / D1.1 / D1.2）。
开源发布前全仓做过一次脱敏，这个脚本负责把「脱敏之后又长回来」变成一条会红的机械闸，
而不是靠下一个人记得。

用法::

    python scripts/scan_privacy.py                 # 扫当前仓库跟踪的文本文件
    python scripts/scan_privacy.py --root <repo>   # 指定仓库根
    python scripts/scan_privacy.py --root <dir> --strict

退出码：**0 = 无违规，1 = 有违规**。参数/环境错误走 1（有违规）或由 `--strict` 的
空扫描域判据拦下，绝不返回 0 —— 「什么都没扫到」被读成 PASS 是这类门禁最容易被静默
废掉的方式。

字面量构造约定：**会自击的字面量一律拼接**（个人用户名、内部工具名、内部端口）。本文件
自己也在扫描域里，写成裸字面量就得给自己开豁免，而「扫描器豁免自己」正好是这类门禁最
常见的失效方式。
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
from pathlib import Path

# ── 会自击的字面量：拼接构造，扫描器扫自己时不需要任何豁免 ────────────────────
_USERNAME = "b1" + "596"
_INTERNAL_REPO_DIR = "videoworkbench" + "\uff08" + "dsh" + "\uff09"
_INTERNAL_WORKDIR = "\u89c6\u9891\u5185\u5bb9\u603b\u7ed3"
_TOOL_AGENT = "work" + "buddy"
_TOOL_GIT = "niu" + "git"
_TOOL_GATEWAY = "mag" + "pie"
_GATEWAY_PORT = "127.0.0.1:" + "3425"
_PROXY_PORT = "127.0.0.1:" + "7897"

# 规则 2 的白名单：明确是占位符的主目录名，不算泄漏。
_PLACEHOLDER_HOMES = frozenset(
    {
        "demo",
        "example",
        "me",
        "user",
        "users",
        "someone",
        "test",
        "tester",
        "alice",
        "bob",
        "x",
        "yourname",
        "runneradmin",
        "public",
        "default",
        "username",
    }
)

# 规则 4 的哨兵白名单：测试里故意写出来的假密钥前缀。宁可放行明确的假值，也不要
# 让真实测试为了「过扫描」去改断言。
_SENTINEL_KEY_PREFIXES = (
    "sk-LEAKTEST",
    "sk-SENTINEL",
    "sk-TOP-SECRET",
    "sk-NESTED-SECRET",
    "sk-mock",
    "sk-abcdef",
    "sk-resource",
    "sk-accept",
    "sk-list",
    "sk-demo",
    "sk-test",
    "sk-example",
    "sk-local",
    "sk-stub",
    "sk-fake",
    "sk-dummy",
    "sk-probe",
    "sk-abc",
)

# 规则 4 的 cookie 哨兵：`tests/wb/test_errors.py` 拿它们验证 `redact()` 会抹掉
# `SESSDATA=` / `bili_jct=` 后面的值。这些都是明显假的短串，不是真 Cookie。
_SENTINEL_COOKIE_VALUES = frozenset(
    {
        "abc123def456",
        "abcdefgh",
        "zzz999",
        "ijklmnop",
        "fake",
        "dummy",
        "mock",
        "sentinel",
        "leaktest",
        "topsecret",
        "redacted",
        "xxx",
    }
)

_RULES: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("personal-username", re.compile(re.escape(_USERNAME))),
    ("internal-repo-dir", re.compile(re.escape(_INTERNAL_REPO_DIR))),
    ("internal-workdir", re.compile(re.escape(_INTERNAL_WORKDIR))),
    ("agent-state-dir", re.compile(r"\.ds" + r"h[/\\]")),
    (
        "internal-tool",
        re.compile(
            "|".join(re.escape(t) for t in (_TOOL_AGENT, _TOOL_GIT, _TOOL_GATEWAY)),
            re.IGNORECASE,
        ),
    ),
    (
        "internal-port",
        re.compile("|".join(re.escape(p) for p in (_GATEWAY_PORT, _PROXY_PORT))),
    ),
    ("credential-openai", re.compile(r"sk-[A-Za-z0-9_-]{20,}")),
    ("credential-github", re.compile(r"ghp_[A-Za-z0-9]{20,}")),
    ("credential-cookie", re.compile(r"(?:SESSDATA|bili_jct)=[A-Za-z0-9%_.\-]{8,}")),
)

# 规则 2：非占位符的个人绝对路径。三种形状，前面不许紧贴 `\w`/`:`/`/`，否则
# `https://example.com/home/index` 这种 URL 会被误判成 Linux 主目录。
_HOME_PATH = re.compile(
    r"(?<![\w.:/])(?:[A-Za-z]:[/\\]{1,2}Users[/\\]{1,2}|/Users/|/home/)([A-Za-z0-9_.\-]+)"
)

# 文档里描述「支持哪些路径形状」时会写出 `/Users/...` 这种举例，它不含任何真实用户名。
# 判据是「后面那段至少有一个字母或数字」——纯点号 / 空串 / 纯连字符都不算一个人。
_HAS_ALNUM = re.compile(r"[A-Za-z0-9]")

# 路径级豁免：**按规则精确豁免**，不是整份文件放行。旧 pywebview 壳的「接入本机网关」
# 是已发布功能，S1 红线明确不许动它；只免它的工具名/端口规则，用户名、凭据、主目录
# 路径这些规则在那些文件里照样生效。
_ALLOWED_RULES: dict[str, frozenset[str]] = {
    "video_workbench/web/js/pages/settings.js": frozenset({"internal-tool", "internal-port"}),
    "video_workbench/web/js/mock.js": frozenset({"internal-tool", "internal-port"}),
    "video_workbench/web/css/app.css": frozenset({"internal-tool"}),
    # 键名里带着内部工具名，所以和上面那批常量一样用拼接构造，否则扫描器扫到自己就红。
    "scripts/accept_" + _TOOL_GATEWAY + ".py": frozenset({"internal-tool", "internal-port"}),
    "scripts/accept_jsonfix.py": frozenset({"internal-tool", "internal-port"}),
    "scripts/accept_jsonfix_quotes.py": frozenset({"internal-tool", "internal-port"}),
    "tests/wb/frontend_test.js": frozenset({"internal-tool", "internal-port"}),
}

_SKIP_SUFFIXES = frozenset(
    {
        ".7z",
        ".bin",
        ".bmp",
        ".class",
        ".db",
        ".dll",
        ".docx",
        ".dylib",
        ".exe",
        ".gif",
        ".gz",
        ".ico",
        ".jar",
        ".jpeg",
        ".jpg",
        ".map",
        ".mov",
        ".mp3",
        ".mp4",
        ".node",
        ".onnx",
        ".otf",
        ".pdf",
        ".png",
        ".pptx",
        ".psd",
        ".pt",
        ".pyc",
        ".rar",
        ".so",
        ".sqlite",
        ".tar",
        ".tgz",
        ".ttf",
        ".wasm",
        ".wav",
        ".webm",
        ".webp",
        ".whl",
        ".woff",
        ".woff2",
        ".xlsx",
        ".zip",
    }
)

_SKIP_DIRS = frozenset({".git", ".venv", "__pycache__", "node_modules"})


def _tracked_files(root: Path) -> list[str] | None:
    """`git ls-files` 拿跟踪面；不是 git 仓库或 git 不可用时返回 None。"""
    try:
        proc = subprocess.run(
            ["git", "-c", "core.quotepath=false", "ls-files", "-z"],
            cwd=str(root),
            capture_output=True,
            check=False,
        )
    except (OSError, ValueError):
        return None
    if proc.returncode != 0:
        return None
    names = [n for n in proc.stdout.decode("utf-8", "replace").split("\0") if n]
    return names or None


def _walk_files(root: Path) -> list[str]:
    """非 git 目录（单测的 tmp_path 夹具）递归遍历。"""
    out: list[str] = []
    for path in sorted(root.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(root).as_posix()
        if any(part in _SKIP_DIRS for part in rel.split("/")):
            continue
        out.append(rel)
    return out


def _is_sentinel(token: str) -> bool:
    return any(token.startswith(prefix) for prefix in _SENTINEL_KEY_PREFIXES)


def _line_hits(line: str, allowed: frozenset[str]) -> list[tuple[str, str]]:
    hits: list[tuple[str, str]] = []
    for rule, pattern in _RULES:
        if rule in allowed:
            continue
        # 逐条匹配而不是只取第一条：同一行里先出现一个哨兵假值、后面才是真凭据
        # 是极常见的形状（"# 例：sk-mock-... 真值是 sk-<24位>"）。只取 search()
        # 的第一条，哨兵一 continue 就把整行的真值一起放行了。
        for found in pattern.finditer(line):
            token = found.group(0)
            if rule == "credential-openai" and _is_sentinel(token):
                continue
            if rule == "credential-cookie":
                value = token.split("=", 1)[1]
                if value.lower() in _SENTINEL_COOKIE_VALUES:
                    continue
            hits.append((rule, token))
            break
    if "home-path" not in allowed:
        for found in _HOME_PATH.finditer(line):
            name = found.group(1)
            if not _HAS_ALNUM.search(name):
                continue
            if name.lower() not in _PLACEHOLDER_HOMES:
                hits.append(("home-path", found.group(0)))
                break
    return hits


def scan(root: Path) -> tuple[int, list[tuple[str, int, str, str]]]:
    rels = _tracked_files(root)
    if rels is None:
        rels = _walk_files(root)
    scanned = 0
    violations: list[tuple[str, int, str, str]] = []
    seen: set[tuple[str, int]] = set()
    for rel in rels:
        if Path(rel).suffix.lower() in _SKIP_SUFFIXES:
            continue
        path = root / rel
        try:
            data = path.read_bytes()
        except OSError:
            continue
        if b"\x00" in data[:8192]:
            continue
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            continue
        scanned += 1
        allowed = _ALLOWED_RULES.get(rel.replace("\\", "/"), frozenset())
        for lineno, line in enumerate(text.splitlines(), 1):
            for rule, token in _line_hits(line, allowed):
                key = (rel, lineno)
                if key in seen:
                    continue
                seen.add(key)
                violations.append((rel, lineno, rule, line.strip()[:140]))
                break
    violations.sort(key=lambda item: (item[0], item[1], item[2]))
    return scanned, violations


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="扫描仓库跟踪的文本文件，命中个人/内部痕迹即失败。",
    )
    parser.add_argument(
        "--root",
        default=str(Path(__file__).resolve().parents[1]),
        help="仓库根（默认是本脚本所在仓库）",
    )
    parser.add_argument(
        "--strict",
        action="store_true",
        help="扫描域为空时判失败（防止 git 不可用被读成 PASS）",
    )
    args = parser.parse_args(argv)

    root = Path(args.root).resolve()
    if not root.is_dir():
        print("PRIVACY_FILES_SCANNED=0 PRIVACY_VIOLATIONS=0 FAIL")
        print(f"--root 不是一个目录：{root}", file=sys.stderr)
        return 1

    scanned, violations = scan(root)
    for rel, lineno, rule, snippet in violations:
        print(f"{rel}:{lineno}: [{rule}] {snippet}")

    total = len(violations)
    if scanned == 0:
        print(f"PRIVACY_FILES_SCANNED=0 PRIVACY_VIOLATIONS={total} FAIL")
        print(
            "扫描域为空：git 拿不到跟踪面、或者路径不对。这不等于没有违规。",
            file=sys.stderr,
        )
        return 1

    verdict = "PASS" if total == 0 else "FAIL"
    print(f"PRIVACY_FILES_SCANNED={scanned} PRIVACY_VIOLATIONS={total} {verdict}")
    if total and args.strict:
        print("--strict：有违规，判失败。", file=sys.stderr)
    return 0 if total == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
