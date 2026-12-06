# -*- coding: utf-8 -*-
"""零裸中文扫描器的牙齿：把四处修复逐个改回去，自检必须红。

## 为什么这一份也必须住进仓库

`scan_bare_cjk_selftest.py` 是常驻判据（21 腿），它证明的是「扫描器现在的行为
符合合同」。但它证明不了自己**有牙**：一个把全部腿都写成 `assert True` 的自检
同样会 21/21 绿。证明「改回去就红」的那一半必须也住进仓库 —— 本仓 AGENTS.md 第六节
点过「%TEMP% 里的哨兵等于不存在」，所以这份不留在一时一地的临时区。

## 它做什么

把 `scan_bare_cjk.py` 复制到 `%TEMP%` 下，逐变体做一次**定点字符串替换**，
再对副本跑 `scan_bare_cjk_selftest.py`：

| 变体 | 改回什么 | 应该红在哪条腿 |
|---|---|---|
| V0 | 不改（控制组） | 不红，rc=0 |
| V1 | 拿掉「空扫描域 fail-closed」守卫 | 空扫描域判 FAIL |
| V2 | 正则字面量整行放行（旧版形状） | 正则行里的裸中文仍被抓到 |
| V3 | 剥离器退回「两条正则硬删」 | 字符串里的 // 不吃掉后面的裸中文 |
| V4 | 把 EXEMPT 死豁免加回来 | 扫描器不再导出 EXEMPT |
| V5 | 拿掉 baseline 父目录 mkdir | 干净树写 baseline 成功 |

**仓库工作区全程零改动**：每个变体各在自己的临时目录里跑，跑完即删。
锚点找不到就 `AssertionError` 直接崩，不许静默跳过 —— 一个锚点错位的变体
跑出来的 rc=0 会被误读成「这条腿没牙」。

用法：
    python desktop/e2e/phase2/scan_bare_cjk_teeth.py
退出码 0 = V0 绿且 V1–V5 全红（牙齿成立），1 = 不成立。
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
SRC = HERE / "scan_bare_cjk.py"
SELFTEST = HERE / "scan_bare_cjk_selftest.py"


def run_variant(name: str, mutate) -> int:
    """在临时副本里跑一个变体，返回自检的退出码。"""
    tmp = Path(tempfile.mkdtemp(prefix="wb-cjk-teeth-"))
    try:
        stage = tmp / "desktop" / "e2e" / "phase2"
        stage.mkdir(parents=True)
        mutated, note = mutate(SRC.read_text(encoding="utf-8"))
        (stage / "scan_bare_cjk.py").write_text(mutated, encoding="utf-8")
        (stage / "scan_bare_cjk_selftest.py").write_text(
            SELFTEST.read_text(encoding="utf-8"), encoding="utf-8"
        )
        env = dict(os.environ)
        env["PYTHONIOENCODING"] = "utf-8"
        proc = subprocess.run(
            [sys.executable, "-u", str(stage / "scan_bare_cjk_selftest.py")],
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=env,
            cwd=str(tmp),
        )
        reds = [
            line.strip()
            for line in (proc.stdout or "").splitlines()
            if line.strip().startswith("RED")
        ]
        print("  " + name + "  rc=" + str(proc.returncode) + "  " + note)
        for red in reds[:3]:
            print("      " + red[:110])
        return proc.returncode
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def m_clean(text: str):
    return text, "(不改)"


def m_no_fail_closed(text: str):
    anchor = "    if not scanned:"
    assert anchor in text, "锚点缺失：fail-closed 守卫"
    return text.replace(anchor, "    if False:"), "拿掉空扫描域守卫"


def m_regex_line_skip(text: str):
    anchor = '        probe = REGEX_CJK.sub("", raw)'
    assert anchor in text, "锚点缺失：REGEX_CJK 摘片段"
    text2 = text.replace(anchor, "        probe = raw")
    gate = "        if not CJK.search(probe):"
    assert gate in text2, "锚点缺失：scan_text 的 CJK 判定"
    text2 = text2.replace(
        gate,
        "        if REGEX_CJK.search(raw):\n            continue\n" + gate,
    )
    return text2, "正则行整行放行（旧版形状）"


def m_naive_stripper(text: str):
    start = text.index("def _strip_line(")
    end = text.index("def strip_comments(")
    naive = (
        "def _strip_line(line: str) -> tuple[str, bool]:\n"
        '    line = re.sub(r"/\\*.*?\\*/", "", line)\n'
        '    return re.sub(r"//[^\\n]*", "", line), False\n'
        "\n\n"
    )
    return text[:start] + naive + text[end:], "剥离器退回正则硬删"


def m_dead_exempt(text: str):
    anchor = "REGEX_PREV = set("
    assert anchor in text, "锚点缺失：REGEX_PREV"
    text2 = text.replace(anchor, 'EXEMPT = re.compile(r"//\\s*cjk-ok\\b")\n' + anchor)
    gate = "        if not CJK.search(probe):"
    assert gate in text2, "锚点缺失：scan_text 的 CJK 判定"
    text2 = text2.replace(gate, "        if EXEMPT.search(raw):\n            continue\n" + gate)
    return text2, "把 EXEMPT 死豁免加回来"


def m_no_mkdir(text: str):
    anchor = "        baseline_path.parent.mkdir(parents=True, exist_ok=True)\n"
    assert anchor in text, "锚点缺失：baseline 父目录 mkdir"
    return text.replace(anchor, ""), "拿掉 baseline 父目录 mkdir"


VARIANTS = (
    ("V0", "干净控制组", m_clean),
    ("V1", "无 fail-closed", m_no_fail_closed),
    ("V2", "正则整行放行", m_regex_line_skip),
    ("V3", "剥离器退回正则", m_naive_stripper),
    ("V4", "EXEMPT 死代码回归", m_dead_exempt),
    ("V5", "无 baseline mkdir", m_no_mkdir),
)


def main() -> int:
    results: dict[str, int] = {}
    for key, label, mutate in VARIANTS:
        results[key] = run_variant(key + " " + label, mutate)
    teeth = [results[k] for k in results if k != "V0"]
    verdict = results["V0"] == 0 and all(rc != 0 for rc in teeth)
    print()
    print("TEETH=" + repr(results))
    print("TEETH_VERDICT=" + ("PASS" if verdict else "FAIL"))
    return 0 if verdict else 1


if __name__ == "__main__":
    sys.exit(main())
