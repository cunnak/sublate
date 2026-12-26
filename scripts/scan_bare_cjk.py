# -*- coding: utf-8 -*-
"""零裸中文静态扫描（Phase 2 S2 · Gate 3 增补）。

## 它补的是什么洞

scan_preburial.py 的 P1 只查「t("...") 的键在 zh-CN.ts 里存不存在」。它看不见
「界面上写死一句中文、根本没走 t()」这种更常见的违规 —— 那句中文不在 t() 里，P1 压根
没有扫描对象。于是「零裸中文」这条红线在 S2 之前没有任何机器闸。

## 扫描口径（三条都要说清，否则很容易做成假闸）

1. 扫描域：desktop/src/**/*.{ts,tsx}，排除 desktop/src/i18n/**（那里就是中文的家）
   与 desktop/src/styles/**（CSS 不在这条扫描的域内）。
2. 先剥注释再扫：块注释与行注释都剥，保留换行数让行号仍然对得上。
3. 正则字面量里的 CJK 是判据本身（如 /[\u4e00-\u9fff]/），放行。

## 边界（写在这里，免得 PASS 被读成「整个 desktop 都干净」）

1. **扫描域只到 `desktop/src`。** `desktop/electron/**` 目前有 18 条裸中文
   （shell-ipc 11 / main 5 / popout-windows 1 / smoke-runner 1），全部是 M2 时代
   就在的历史债，S2 一条没新增。主进程没有 i18n 层，把它们也纳入这条闸等于顺手
   开一笔 S2 范围外的改造，所以此处**只登记不扫描**。读 PASS 时必须连这句一起读。
2. **没有行内豁免。** 早先版本留了 `// cjk-ok` 的豁免正则，但它在剥注释之后才跑，
   永远命中不到——是一条「docstring 说防住了、实际没防住」的死代码，已删。要放行
   就老老实实走 `t()`；正则字面量里的 CJK 另有 REGEX_CJK 放行（那是判据本身）。
3. **扫描域为空判 FAIL，不判 PASS。** `--root` 拼错时 `files_scanned=0`，旧版会
   直接 PASS（`BARE_CJK_NEW=0 TOTAL=0`），闸自己变成摆设。现在 0 文件 = 红。

## 为什么要 baseline 棘轮，而不是硬断言 0

S2 开工时 desktop/src 里已有 96 条裸中文，全在 4 个 M2 时代就存在的文件里：
  src/Showcase.tsx 48 / src/components/M2AcceptancePanel.tsx 43 /
  src/panels/NleDeliveryPanel.tsx 4 / src/workspace/ProjectCapsule.tsx 1
截至 M2 Showcase 退役后，上述历史债已全部清零，`desktop/src` 达到 0 条，
`bare_cjk_baseline.txt` 保持为空（保留路径兼容 build-windows.yml 预检），`--strict` 已通过。

硬断言 0 的后果只有两种，都不好：Gate 3 永远红（交付被历史债堵死），或者有人为了让
闸变绿而把扫描域缩窄（假闸）。所以用棘轮：

- 新代码必须 0：baseline 之外出现任何一条裸中文 => FAIL。这是有牙的那一半。
- 历史债不许长：总数 > baseline 总数 => FAIL。
- 历史债只许减：某文件降到 0 却还留在 baseline 里 => FAIL（逼人回来删名单）。
- baseline 必须住进仓库（本仓 AGENTS.md 点过「%TEMP% 里的判据等于不存在」）。

--strict 保留硬断言 0 的模式，给「历史债清完那天」用。

用法：
    python desktop/e2e/phase2/scan_bare_cjk.py --root desktop
    python desktop/e2e/phase2/scan_bare_cjk.py --root desktop --strict
    python desktop/e2e/phase2/scan_bare_cjk.py --root desktop --write-baseline
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

EXTS = {".ts", ".tsx"}

#: 排除目录（相对 --root）。i18n 是中文真源；styles 是 CSS。
EXCLUDE_DIRS = ("src/i18n", "src/styles")

#: CJK 统一表意文字（含扩展 A 与兼容区）+ 中文标点。
CJK = re.compile(
    "[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff"
    "\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]"
)

#: 正则字面量里的 CJK 是判据本身，不是文案。
REGEX_CJK = re.compile(r"/[^/\n]*\\u[0-9a-fA-F]{4}")

#: baseline 默认落点（与本脚本同目录，scripts/bare_cjk_baseline.txt）。
BASELINE_NAME = "bare_cjk_baseline.txt"


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8", errors="replace")


#: `/` 前面出现这些符号（或行首）时，它是正则字面量的开头，不是除号。
REGEX_PREV = set("(,=:[!&|?{};+-*%<>~^")


def _strip_line(line: str) -> tuple[str, bool]:
    """剥掉单行里的注释，返回 (剩下的代码, 是否开了没闭合的块注释)。

    逐行处理而不是整文件带状态：普通字符串与正则字面量都不能跨行，引号状态
    必须在新行清零。整文件带状态会被一行里认错的那个引号一路带跑 —— 实测
    `TimelinePanel.tsx` 里 `/"/g` 那个正则让后面 80 多行的注释全被当成字符串。
    """
    out: list[str] = []
    i = 0
    n = len(line)
    quote = ""
    prev = ""
    while i < n:
        ch = line[i]
        nxt = line[i + 1] if i + 1 < n else ""
        if quote:
            out.append(ch)
            if ch == "\\" and nxt:
                out.append(nxt)
                i += 2
                continue
            if ch == quote:
                quote = ""
            i += 1
            continue
        if ch in "\"'`":
            quote = ch
            out.append(ch)
            prev = ch
            i += 1
            continue
        if ch == "/" and nxt == "/":
            break
        if ch == "/" and nxt == "*":
            j = line.find("*/", i + 2)
            if j < 0:
                return "".join(out), True
            i = j + 2
            continue
        if ch == "/" and (prev == "" or prev in REGEX_PREV):
            j = i + 1
            in_class = False
            while j < n:
                c = line[j]
                if c == "\\":
                    j += 2
                    continue
                if c == "[":
                    in_class = True
                elif c == "]":
                    in_class = False
                elif c == "/" and not in_class:
                    break
                j += 1
            out.append(line[i : j + 1])
            i = j + 1
            prev = "/"
            continue
        out.append(ch)
        if not ch.isspace():
            prev = ch
        i += 1
    return "".join(out), False


def strip_comments(text: str) -> str:
    """剥注释但保留换行数，让行号仍然对得上。

    早先版本用两条正则硬删，于是 `const u = "http://x"; const label = "中文";`
    里的 `//` 被当成注释起点，后半行连同那句中文一起被吃掉 —— 静默假阴性。
    两处都必须认得（字符串与正则字面量），否则闸的判据能被代码形状绕过去。
    """
    out: list[str] = []
    in_block = False
    for line in text.split("\n"):
        if in_block:
            j = line.find("*/")
            if j < 0:
                out.append("")
                continue
            in_block = False
            line = line[j + 2 :]
        kept, opens = _strip_line(line)
        if opens:
            in_block = True
        out.append(kept)
    return "\n".join(out)


#: --electron 扫描域的排除项（相对 --root）。i18n.ts 是主进程词条的家（中文真源）；
#: smoke-runner.ts 与 smoke/ 是验收夹具，判据里留着可读的中文。
ELECTRON_EXCLUDE_FILES = ("electron/i18n.ts", "electron/smoke-runner.ts")
ELECTRON_EXCLUDE_DIRS = ("electron/smoke/",)


def walk_electron(root: Path) -> list[Path]:
    """<root>/electron/**/*.ts，扣掉 ELECTRON_EXCLUDE_*。目录不存在时返回空列表。"""
    base = root / "electron"
    out: list[Path] = []
    if not base.is_dir():
        return out
    for path in base.rglob("*"):
        if not path.is_file() or path.suffix.lower() != ".ts":
            continue
        rel = path.relative_to(root).as_posix()
        if rel in ELECTRON_EXCLUDE_FILES:
            continue
        if any(rel.startswith(prefix) for prefix in ELECTRON_EXCLUDE_DIRS):
            continue
        out.append(path)
    return sorted(out)


def scan_electron_tree(root: Path) -> tuple[list[str], int]:
    """返回 ([违规明细], 扫描文件数)。判据与 src 侧同一套（剥注释 + 正则片段放行）。"""
    details: list[str] = []
    files = walk_electron(root)
    for path in files:
        rel = path.relative_to(root).as_posix()
        for lineno, snippet in scan_text(strip_comments(read(path))):
            details.append(rel + ":" + str(lineno) + ": " + snippet)
    return details, len(files)


def walk(root: Path) -> list[Path]:
    src = root / "src"
    out: list[Path] = []
    for path in src.rglob("*"):
        if not path.is_file() or path.suffix.lower() not in EXTS:
            continue
        rel = path.relative_to(root).as_posix()
        if any(rel.startswith(d + "/") for d in EXCLUDE_DIRS):
            continue
        out.append(path)
    return sorted(out)


def scan_text(code: str) -> list[tuple[int, str]]:
    """返回 [(行号, 命中片段)]。入参必须是已剥注释的文本。"""
    hits: list[tuple[int, str]] = []
    for lineno, raw in enumerate(code.splitlines(), start=1):
        # 只摘掉正则字面量那几段，不整行放行：一行里既有 `/[\u4e00-\u9fff]/`
        # 又有一句裸中文时，整行放行会把真违规一起漏掉（旧版就是这么漏的）。
        probe = REGEX_CJK.sub("", raw)
        if not CJK.search(probe):
            continue
        hits.append((lineno, raw.strip()[:160]))
    return hits


def scan_tree(root: Path) -> tuple[dict[str, int], list[str]]:
    """返回 ({相对路径: 条数}, [违规明细])。"""
    per_file: dict[str, int] = {}
    details: list[str] = []
    for path in walk(root):
        rel = path.relative_to(root).as_posix()
        hits = scan_text(strip_comments(read(path)))
        if not hits:
            continue
        per_file[rel] = len(hits)
        for lineno, snippet in hits:
            details.append(rel + ":" + str(lineno) + ": " + snippet)
    return per_file, details


def load_baseline(path: Path) -> dict[str, int]:
    """读 baseline。每行 <相对路径> TAB <条数>，# 开头是注释。"""
    if not path.is_file():
        return {}
    out: dict[str, int] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        rel, _, count = line.partition("\t")
        try:
            out[rel.strip()] = int(count.strip() or 0)
        except ValueError:
            continue
    return out


def render_baseline(per_file: dict[str, int]) -> str:
    lines = [
        "# 零裸中文 baseline（Phase 2 S2 开工时的历史债，棘轮用）。",
        "# 格式：<desktop/src 下的相对路径> <TAB> <条数>。",
        "# 规矩：新文件不许进来；某个文件降到 0 必须从这里删掉（扫描器会红）。",
    ]
    for rel in sorted(per_file, key=lambda k: (-per_file[k], k)):
        lines.append(rel + "\t" + str(per_file[rel]))
    return "\n".join(lines) + "\n"


def _run_electron(root: Path) -> int:
    """--electron 分支：主进程零裸中文硬闸。空扫描域 fail-closed。"""
    details, scanned = scan_electron_tree(root)
    print("[bare-cjk:electron] root=" + str(root))
    print("  files_scanned=" + str(scanned))
    print("  excluded=" + str(list(ELECTRON_EXCLUDE_FILES) + list(ELECTRON_EXCLUDE_DIRS)))
    print("  hits=" + str(len(details)))
    for line in details[:200]:
        print("    " + line)
    if not scanned:
        print("  PROBLEM: electron 扫描域为空（" + str(root / "electron") + " 下没有 .ts），拒绝判 PASS")
        print("ELECTRON_BARE_CJK_VERDICT=FAIL")
        return 1
    print("ELECTRON_BARE_CJK_VERDICT=" + ("PASS" if not details else "FAIL"))
    return 0 if not details else 1


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="零裸中文静态扫描（desktop/src）")
    parser.add_argument("--root", default="desktop", help="desktop 目录（默认 desktop）")
    parser.add_argument("--strict", action="store_true", help="硬断言 0，不看 baseline")
    parser.add_argument("--write-baseline", action="store_true", help="把当前分布写成 baseline")
    parser.add_argument("--baseline", default="", help="baseline 路径")
    parser.add_argument(
        "--electron",
        action="store_true",
        help="改扫 <root>/electron/**/*.ts（主进程），零裸中文硬断言，不看 baseline",
    )
    args = parser.parse_args(argv)

    root = Path(args.root).resolve()
    baseline_path = (
        Path(args.baseline) if args.baseline else Path(__file__).resolve().parent / BASELINE_NAME
    )

    if args.electron:
        return _run_electron(root)

    per_file, details = scan_tree(root)
    total = sum(per_file.values())
    scanned = walk(root)

    print("[bare-cjk] root=" + str(root))
    print("  files_scanned=" + str(len(scanned)))
    print("  excluded=" + str(list(EXCLUDE_DIRS)))
    print("  files_with_hits=" + str(len(per_file)))

    if args.write_baseline:
        baseline_path.parent.mkdir(parents=True, exist_ok=True)
        baseline_path.write_text(render_baseline(per_file), encoding="utf-8")
        print("  wrote_baseline=" + str(baseline_path) + " entries=" + str(len(per_file)))
        print("BARE_CJK_TOTAL=" + str(total))
        print("BARE_CJK_VERDICT=PASS")
        return 0

    # 空扫描域必须 fail-closed。--root 拼错时 walk() 返回 0 个文件，
    # 旧版会算出 NEW=0 TOTAL=0 然后 PASS —— 闸自己变成摆设。
    if not scanned:
        print("  PROBLEM: 扫描域为空（" + str(root / "src") + " 下没有 .ts/.tsx），拒绝判 PASS")
        print("BARE_CJK_NEW=0 BARE_CJK_TOTAL=0 BARE_CJK_BASELINE=0")
        print("BARE_CJK_VERDICT=FAIL")
        return 1

    if args.strict:
        for line in details[:40]:
            print("    " + line)
        print(
            "BARE_CJK_NEW=" + str(total) + " BARE_CJK_TOTAL=" + str(total) + " BARE_CJK_BASELINE=0"
        )
        print("BARE_CJK_VERDICT=" + ("PASS" if total == 0 else "FAIL"))
        return 0 if total == 0 else 1

    baseline = load_baseline(baseline_path)
    baseline_total = sum(baseline.values())

    new_files = sorted(set(per_file) - set(baseline))
    grown = sorted(rel for rel in set(per_file) & set(baseline) if per_file[rel] > baseline[rel])
    stale = sorted(rel for rel in baseline if rel not in per_file)

    problems: list[str] = []
    if new_files:
        problems.append("新增裸中文文件 " + str(len(new_files)) + " 个：" + str(new_files))
        for rel in new_files:
            for line in details:
                if line.startswith(rel + ":"):
                    print("    NEW " + line)
    if grown:
        problems.append("历史债变多：" + str([(r, baseline[r], per_file[r]) for r in grown]))
        for rel in grown:
            for line in details:
                if line.startswith(rel + ":"):
                    print("    GROWN " + line)
    if stale:
        problems.append("这些文件已清零，请从 baseline 删掉：" + str(stale))
    if total > baseline_total:
        problems.append("总数 " + str(total) + " 超过 baseline " + str(baseline_total))

    for p in problems:
        print("  PROBLEM: " + p)

    print(
        "BARE_CJK_NEW="
        + str(len(new_files) + len(grown))
        + " BARE_CJK_TOTAL="
        + str(total)
        + " BARE_CJK_BASELINE="
        + str(baseline_total)
    )
    print("BARE_CJK_VERDICT=" + ("PASS" if not problems else "FAIL"))
    return 0 if not problems else 1


if __name__ == "__main__":
    sys.exit(main())
