#!/usr/bin/env python
"""G9：读取 S1 写集白名单，逐项比对 git 改动的每个路径。

用法：
    python scripts/check_write_set.py --write-set build/accept/phase1_s1/write_set.txt

stdout 必须出现 WRITE_SET_VIOLATIONS=0；N != 0 时退出码为 1。
"""

from __future__ import annotations

import argparse
import fnmatch
import subprocess
from pathlib import Path


PROJ = Path(__file__).resolve().parent.parent


def _git_bytes(repo: Path, *args: str) -> bytes:
    proc = subprocess.run(
        ["git", *args],
        cwd=str(repo),
        check=False,
        capture_output=True,
    )
    if proc.returncode != 0:
        raise SystemExit(
            f"git {' '.join(args)} 失败（{proc.returncode}）：{proc.stderr.decode('utf-8', 'replace').strip()}"
        )
    return proc.stdout


def _normalize(path: str) -> str:
    value = str(path or "").strip().replace("\\", "/")
    while value.startswith("./"):
        value = value[2:]
    return value


def _status_paths(repo: Path) -> set[str]:
    """按 NUL 分隔读取 porcelain，保留含空格/中文的原生路径；R/C 同时记旧路径与新路径。"""
    paths: set[str] = set()
    entries = _git_bytes(repo, "status", "--porcelain=v1", "-z", "--untracked-files=all").split(
        b"\0"
    )
    index = 0
    while index < len(entries):
        entry = entries[index]
        index += 1
        if len(entry) < 4:
            continue
        status = entry[:2]
        raw = entry[3:].decode("utf-8", "surrogateescape")
        if raw:
            paths.add(_normalize(raw))
        if status[0:1] in (b"R", b"C") or status[1:2] in (b"R", b"C"):
            if index < len(entries):
                target = entries[index].decode("utf-8", "surrogateescape")
                index += 1
                if target:
                    paths.add(_normalize(target))
    return paths


def _allowed(path: str, patterns: list[str]) -> bool:
    for raw in patterns:
        pattern = _normalize(raw)
        if not pattern or pattern.startswith("#"):
            continue
        if pattern.endswith("/**"):
            prefix = pattern[:-3].rstrip("/")
            if path == prefix or path.startswith(prefix + "/"):
                return True
        elif pattern.endswith("/"):
            if path.startswith(pattern):
                return True
        elif "*" in pattern or "?" in pattern:
            if fnmatch.fnmatch(path, pattern):
                return True
        elif path == pattern:
            return True
    return False


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", default=str(PROJ))
    parser.add_argument("--write-set", default="build/accept/phase1_s1/write_set.txt")
    args = parser.parse_args()

    repo = Path(args.repo).resolve()
    write_set = Path(args.write_set)
    if not write_set.is_absolute():
        write_set = (Path.cwd() / write_set).resolve()
        if not write_set.is_file():
            write_set = (repo / args.write_set).resolve()
    if not write_set.is_file():
        print(f"WRITE_SET_FILE_MISSING={write_set}")
        print("WRITE_SET_VIOLATIONS=1")
        return 1

    patterns = [
        line.strip() for line in write_set.read_text(encoding="utf-8").splitlines() if line.strip()
    ]
    changed = _status_paths(repo)
    violations = sorted(path for path in changed if not _allowed(path, patterns))

    for path in violations:
        print(f"[violation] {path}")
    print(f"WRITE_SET_PATHS={len(changed)}")
    print(f"WRITE_SET_VIOLATIONS={len(violations)}")
    if violations:
        print("WRITE_SET_VERDICT FAIL")
        return 1
    print("WRITE_SET_VERDICT PASS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
