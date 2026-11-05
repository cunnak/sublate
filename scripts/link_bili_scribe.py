"""一次性 setup：把 bili_scribe 接到仓库根（Windows 目录联接，不需要管理员权限）。

为什么要有这个脚本：bili_scribe 是**整个仓库**作为 submodule 挂在
`third_party/bili-scribe`，包本体在 `third_party/bili-scribe/bili_scribe/`。
而 `video_workbench` 与全部测试都是按「仓库根下有 `bili_scribe/` 这个包」写的
（15 个 import 站点 + 18 个测试文件），所以根上要有一个指向包本体的入口。

不用复制：复制等于造第二份真源，字节锁与 drift 闸就变成对自己复制品的对账。
不用 sys.path 补丁：那会让「import 顺序」变成新的坑，而且冻结打包还得再配一遍。
目录联接（junction）在文件层面就是那个目录本身，`git status` 里已忽略。

用法：`.venv/Scripts/python.exe scripts/link_bili_scribe.py`
（`git clone --recursive` 之后跑一次；非 Windows 会退化成符号链接。）
"""
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PKG = ROOT / "third_party" / "bili-scribe" / "bili_scribe"
LINK = ROOT / "bili_scribe"


def main() -> int:
    if not PKG.is_dir():
        print(f"[x] 找不到包本体：{PKG}\n    先跑 git submodule update --init --recursive")
        return 2
    if LINK.is_symlink() or LINK.exists():
        already = LINK.resolve() == PKG.resolve() if LINK.is_symlink() else False
        if already:
            print(f"[ok] 联接已就位：{LINK} -> {PKG}")
            return 0
        if LINK.is_symlink():
            LINK.unlink()
        else:
            print(f"[x] {LINK} 是一个真实目录，不敢替你删。请人工确认后移除再跑。")
            return 2
    if os.name == "nt":
        r = subprocess.run(["cmd", "/c", "mklink", "/J", str(LINK), str(PKG)],
                           capture_output=True, text=True, encoding="utf-8", errors="replace")
        if r.returncode != 0:
            print("[x] mklink /J 失败：", (r.stdout or "") + (r.stderr or ""))
            return 1
    else:
        LINK.symlink_to(PKG, target_is_directory=True)
    print(f"[ok] 已建联接：{LINK} -> {PKG}")
    import bili_scribe.config  # noqa: F401  自证可用
    print("[ok] import bili_scribe.config 通过")
    return 0


if __name__ == "__main__":
    sys.path.insert(0, str(ROOT))
    sys.exit(main())
