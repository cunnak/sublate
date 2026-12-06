# -*- coding: utf-8 -*-
"""零裸中文扫描器的常驻自检（Phase 2 S2 · Gate 3）。

## 为什么要有这一份

scan_bare_cjk.py 是 Gate 3 里唯一一条「判据能被代码形状绕过」的闸：它自己是个
词法分析器，分析错了不会报错，只会少报违规 —— 也就是假绿。开工首版就有三处：

1. **扫描域为空判 PASS**。`--root` 拼错 ⇒ `files_scanned=0` ⇒ `NEW=0 TOTAL=0` ⇒ PASS。
2. **`// cjk-ok` 豁免是死代码**。`strip_comments()` 先把整段注释删掉，豁免正则才跑，
   永远命中不到。docstring 说防住了，实际没防住。
3. **剥离器不认字符串与正则字面量**。`const u = "http://x"; const label = "中文";`
   里的 `//` 被当注释起点，后半行连中文一起吃掉；`/"/g` 这种正则更狠，实测把
   `TimelinePanel.tsx` 后面 80 多行的注释全带成「字符串」而不剥。

三处今天都没造成假绿（真命中 0 条），但都属于「闸说了它防住、实际没防住」。
本文件把这三类形状钉成常驻腿：谁把剥离器改回正则硬删、谁把空扫描域改回 PASS、
谁把正则行整行放行，这里立刻红。

## 它不做什么

不碰仓库工作区。全部腿用内存字符串 + `tempfile` 下的最小树，跑完即删。
不替代 Gate 3 本身：真树扫描仍由 `scan_bare_cjk.py --root desktop` 跑。

用法：
    python desktop/e2e/phase2/scan_bare_cjk_selftest.py
退出码 0 = 全绿，1 = 有腿红了。
"""

from __future__ import annotations

import io
import shutil
import sys
import tempfile
from contextlib import redirect_stdout
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import scan_bare_cjk as S  # noqa: E402  (要先把本目录塞进 sys.path)

#: 裸中文的最小样本。用 \u 转义写，免得本文件自己被自己的闸判成违规。
ZH = "\u4e2d\u6587"

OK = 0
RED = 0


def check(name: str, cond: bool, detail: str = "") -> None:
    global OK, RED
    if cond:
        OK += 1
        print("  ok   " + name)
    else:
        RED += 1
        print("  RED  " + name + (("  <- " + detail) if detail else ""))


def hits_of(src: str) -> list[tuple[int, str]]:
    return S.scan_text(S.strip_comments(src))


def leg_stripper() -> None:
    print("[leg] 剥离器：字符串 / 正则 / 注释")

    # 字符串里的 // 不许当注释起点（F3 主形状）
    got = hits_of('const u = "http://x"; const label = "' + ZH + '";')
    check("字符串里的 // 不吃掉后面的裸中文", len(got) == 1, repr(got))

    # 正则字面量里的引号不许把后续代码带成字符串（TimelinePanel 那个形状）
    got = hits_of('const s = raw.replace(/"/g, ""); const l = "' + ZH + '";')
    check("正则里的引号不吞掉后面的裸中文", len(got) == 1, repr(got))

    # 真行注释必须剥掉
    check("行注释被剥掉", hits_of("const a = 1; // " + ZH) == [])

    # 真块注释必须剥掉
    check("块注释被剥掉", hits_of("const a = 1; /* " + ZH + " */ const b = 2;") == [])

    # 模板字面量里的裸中文是真违规，不许放行
    check("模板字面量里的裸中文算违规", len(hits_of("const t2 = `" + ZH + "`;")) == 1)

    # 字符串里的转义引号不许把状态带跑
    got = hits_of('const q = "a\\"b"; const l = "' + ZH + '";')
    check("转义引号不吞掉后面的裸中文", len(got) == 1, repr(got))

    # 除号不许被当正则开头
    got = hits_of('const r = a / b; const l = "' + ZH + '";')
    check("除号不被当正则开头", len(got) == 1, repr(got))

    # 跨行块注释要保住行数（行号才对得上）
    multi = "a\n/* x\ny\n*/\n" + ZH
    stripped = S.strip_comments(multi)
    check("跨行块注释保留行数", len(stripped.split("\n")) == len(multi.split("\n")))
    check("跨行块注释后的裸中文仍被抓到", len(hits_of(multi)) == 1)


def leg_regex_exemption() -> None:
    print("[leg] 正则字面量的放行只摘片段、不整行")

    # 纯正则行：放行
    check(
        "纯正则字面量行不算违规",
        hits_of("const re = /[\\u4e00-\\u9fff]/;") == [],
    )

    # 正则 + 同一行的裸中文：必须抓到那一条（旧版整行 continue，漏了）
    got = hits_of('const re = /[\\u4e00-\\u9fff]/; const l = "' + ZH + '";')
    check("正则行里的裸中文仍被抓到", len(got) == 1, repr(got))


def leg_no_dead_exemption() -> None:
    print("[leg] 没有死豁免")

    check(
        "扫描器不再导出 EXEMPT（死代码已删）",
        not hasattr(S, "EXEMPT"),
        "EXEMPT 又回来了：它剥完注释才跑，永远命中不到",
    )


def leg_fail_closed() -> None:
    print("[leg] 空扫描域 fail-closed")

    tmp = Path(tempfile.mkdtemp(prefix="wb-barecjk-selftest-"))
    try:
        # 没有 src 目录的 root：旧版会 NEW=0 TOTAL=0 然后 PASS
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = S.main(["--root", str(tmp)])
        out = buf.getvalue()
        check("空扫描域判 FAIL", rc == 1, "rc=" + str(rc))
        check("空扫描域不打印 PASS", "BARE_CJK_VERDICT=PASS" not in out, out[-160:])

        # 对照腿：有文件的 root 必须照常判（防上面那条因路径写错而恒真）
        src = tmp / "src"
        src.mkdir()
        (src / "clean.ts").write_text("const a = 1;\n", encoding="utf-8")
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = S.main(["--root", str(tmp), "--write-baseline"])
        check("干净树写 baseline 成功", rc == 0, "rc=" + str(rc))
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = S.main(["--root", str(tmp)])
        check("干净树扫描 PASS", rc == 0 and "BARE_CJK_VERDICT=PASS" in buf.getvalue())
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def leg_ratchet() -> None:
    print("[leg] 棘轮三个方向都有牙")

    tmp = Path(tempfile.mkdtemp(prefix="wb-barecjk-selftest-"))
    try:
        src = tmp / "src"
        src.mkdir()
        legacy = src / "Legacy.tsx"
        legacy.write_text('const a = "' + ZH + '";\n', encoding="utf-8")
        buf = io.StringIO()
        with redirect_stdout(buf):
            S.main(["--root", str(tmp), "--write-baseline"])
        check("baseline 记下 1 条", "entries=1" in buf.getvalue(), buf.getvalue()[-160:])

        # 历史债变多 -> 红
        legacy.write_text('const a = "' + ZH + '";\nconst b = "' + ZH + '";\n', encoding="utf-8")
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = S.main(["--root", str(tmp)])
        check("历史债变多判 FAIL", rc == 1, "rc=" + str(rc))

        # 新文件 -> 红
        legacy.write_text('const a = "' + ZH + '";\n', encoding="utf-8")
        (src / "New.tsx").write_text('const b = "' + ZH + '";\n', encoding="utf-8")
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = S.main(["--root", str(tmp)])
        check("新文件判 FAIL", rc == 1, "rc=" + str(rc))

        # 清零但还在 baseline 里 -> 红（逼人回来删名单）
        (src / "New.tsx").unlink()
        legacy.write_text("const a = 1;\n", encoding="utf-8")
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = S.main(["--root", str(tmp)])
        check("清零未删名单判 FAIL", rc == 1, "rc=" + str(rc))

        # --strict 硬断言 0
        legacy.write_text('const a = "' + ZH + '";\n', encoding="utf-8")
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = S.main(["--root", str(tmp), "--strict"])
        check("--strict 对 1 条判 FAIL", rc == 1, "rc=" + str(rc))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def main() -> int:
    for leg in (
        leg_stripper,
        leg_regex_exemption,
        leg_no_dead_exemption,
        leg_fail_closed,
        leg_ratchet,
    ):
        leg()
    print()
    print("BARE_CJK_SELFTEST_OK=" + str(OK) + " RED=" + str(RED))
    print("BARE_CJK_SELFTEST_VERDICT=" + ("PASS" if RED == 0 else "FAIL"))
    return 0 if RED == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
