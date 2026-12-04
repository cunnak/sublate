# -*- coding: utf-8 -*-
"""M6 预埋 1-5 机械扫描。

P1 i18n 强类型骨架：所有 TSX 的 t("...") 键必须存在于 zh-CN.ts；t() 形参必须是 I18nKey。
P2 RPC 错误语义码解析器：error-message.ts 存在并导出 resolveRpcError；业务页/面板使用它。
P3 跨平台路径工具：shared/path-utils.ts 五个导出齐全；desktop/src 无 split 反斜杠/盘符正则。
P4 Electron 平台适配边界：desktop/electron/platform 存在；渲染层无 process.platform。
P5 NLE 交付面板预埋：fcpxml -> otio -> premiere_xml -> bundle -> jianying 排序、默认 fcpxml、兼容槽位、显式 channel。

任一违规 -> EXIT=1；全 0 -> EXIT=0。
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

EXTS = {".ts", ".tsx", ".js", ".jsx"}


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8", errors="replace")


def strip_comments(text: str) -> str:
    text = re.sub(r"/\*.*?\*/", lambda m: "\n" * m.group(0).count("\n"), text, flags=re.S)
    return re.sub(r"//[^\n]*", "", text)


def walk(root: Path) -> list[Path]:
    return [path for path in root.rglob("*") if path.is_file() and path.suffix.lower() in EXTS]


def scan(root: Path) -> dict[str, object]:
    src = root / "src"
    i18n_file = src / "i18n" / "zh-CN.ts"
    index_file = src / "i18n" / "index.ts"
    error_file = src / "i18n" / "error-message.ts"
    path_utils = root / "shared" / "path-utils.ts"
    platform_dir = root / "electron" / "platform"
    nle_file = src / "panels" / "NleDeliveryPanel.tsx"

    files = walk(src)
    failures: list[str] = []

    # P1
    keys = (
        set(re.findall(r'^\s*"([^"]+)":', read(i18n_file), flags=re.M))
        if i18n_file.is_file()
        else set()
    )
    missing: list[str] = []
    for path in files:
        if path.suffix not in {".tsx", ".ts"}:
            continue
        code = strip_comments(read(path))
        for match in re.finditer(r'\bt\(\s*"([^"]+)"', code):
            key = match.group(1)
            if key.endswith("."):
                if any(candidate.startswith(key) for candidate in keys):
                    continue
            if key not in keys:
                missing.append(str(path.relative_to(root)) + " :: " + key)
    if missing:
        failures.append("P1_MISSING_I18N_KEYS=" + str(len(missing)))
    typed = index_file.is_file() and "key: I18nKey" in read(index_file)
    if not typed:
        failures.append("P1_T_NOT_TYPED")

    # P2
    error_text = read(error_file) if error_file.is_file() else ""
    p2_core = all(
        token in error_text
        for token in ("msg_code", "msg_params", "resolveRpcError", "err.UNKNOWN")
    )
    if not p2_core:
        failures.append("P2_ERROR_RESOLVER_INCOMPLETE")
    resolver_uses = 0
    for path in files:
        rel = str(path.relative_to(src)).replace("\\", "/")
        if rel.startswith("pages/") or rel.startswith("panels/"):
            code = strip_comments(read(path))
            resolver_uses += code.count("resolveRpcError") + code.count("resolveUnknownError")
    if resolver_uses == 0:
        failures.append("P2_NO_RESOLVER_USE")

    # P3
    p3_text = read(path_utils) if path_utils.is_file() else ""
    p3_exports = all(
        name in p3_text
        for name in (
            "pathBasename",
            "pathDirname",
            "pathExtname",
            "truncatePathMiddle",
            "normalizeDisplayPath",
        )
    )
    if not p3_exports:
        failures.append("P3_PATH_UTILS_INCOMPLETE")
    split_hits = 0
    drive_hits = 0
    split_patterns = ('.split("\\\\")', ".split('\\\\')", '+ "\\\\"', "+ '\\\\'")
    for path in files:
        code = strip_comments(read(path))
        split_hits += sum(code.count(token) for token in split_patterns)
        if re.search(r"/\^?\[[^\]]*A-Za-z[^\]]*\][^/\n]*/", code):
            drive_hits += 1
    if split_hits:
        failures.append("P3_SPLIT_BACKSLASH_HITS=" + str(split_hits))
    if drive_hits:
        failures.append("P3_DRIVE_REGEX_HITS=" + str(drive_hits))

    # P4
    platform_files = list(platform_dir.glob("*.ts")) if platform_dir.is_dir() else []
    if not platform_files:
        failures.append("P4_PLATFORM_DIR_EMPTY")
    process_hits = 0
    for path in files:
        process_hits += len(re.findall(r"process\.platform", strip_comments(read(path))))
    if process_hits:
        failures.append("P4_PROCESS_PLATFORM_HITS=" + str(process_hits))

    # P5
    nle = strip_comments(read(nle_file)) if nle_file.is_file() else ""
    p5_checks_channel_order = ("fcpxml:", "otio:", "premiere_xml:", "bundle:", "jianying:")
    p5_checks_positions = tuple(nle.find(key) for key in p5_checks_channel_order)
    p5_checks_default_markers = ('useState<string>("fcpxml")', "resolveDefaultChannel", '"fcpxml"')
    p5_checks = {
        "P5_CHANNEL_ORDER": all(pos >= 0 for pos in p5_checks_positions)
        and all(p5_checks_positions[i] < p5_checks_positions[i + 1] for i in range(4)),
        "P5_DEFAULT_FCPXML": all(marker in nle for marker in p5_checks_default_markers)
        and 'useState<string>("otio")' not in nle,
        "P5_COMPAT_FALLBACK": 'compat.compat_code ?? "nle.jianying.v5_limit"' in nle,
        "P5_EXPLICIT_CHANNEL": re.search(r"channel:\s*selected", nle) is not None,
    }
    failures.extend(name for name, ok in p5_checks.items() if not ok)

    return {
        "files_scanned": len(files),
        "i18n_keys": len(keys),
        "p1_missing": len(missing),
        "p2_resolver_uses": resolver_uses,
        "p3_exports": p3_exports,
        "p3_split_hits": split_hits,
        "p3_drive_hits": drive_hits,
        "p4_platform_files": len(platform_files),
        "p4_process_hits": process_hits,
        "p5_checks": p5_checks,
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", default=None)
    args = parser.parse_args()
    root = Path(args.root).resolve() if args.root else Path(__file__).resolve().parents[2]
    result = scan(root)
    print("[preburial] root=" + str(root))
    for key, value in result.items():
        if key != "failures":
            print("  " + key + "=" + str(value))
    if result["failures"]:
        print("PREBURIAL_VIOLATIONS=" + ",".join(str(item) for item in result["failures"]))
        print("PREBURIAL_VERDICT FAIL")
        return 1
    print("PREBURIAL_VIOLATIONS=0")
    print("PREBURIAL_VERDICT PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
