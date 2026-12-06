"""零 GPL 扫描器（`scripts/gpl_scan.py`）的判据。

## 这一层的边界

扫描器有两个能力面，测试也分两组：

1. **静态面**（`scan_for_gpl`）：按文件名 / 路径 / 二进制内容找 GPL 证据。
   全部用 `tmp_path` 造假夹具，不依赖任何构建残留。
2. **执行面**（`probe_lgpl_ffmpeg`）：跑真 `ffmpeg.exe` 的三条命令。判据的**逻辑**用
   `_lgpl_verdict()` 拿合成文本钉住；真样本那条走 `skipif`，因为 S1 的 LGPL 缓存是
   构建残留、干净检出时不在。

## 为什么「必须命中」的用例比「必须不命中」的更重要

gate-runner v1 的读数 `scanned=4080 hits=158` 里，154 条是 `av.libs` 的路径命中、
4 条是真 GPL dll。把判据放宽到「零命中」很容易——把 token 全删了也零命中。
所以每一条「不该报」的用例都配一条**同形状、只差一个字符**的「必须报」用例：
`libavcodec-62.dll`（不报）对 `av.libs/libx264-165.dll`（报）；
`LGPL-ffmpeg.exe`（不报）对 `gpl-ffmpeg.exe`（报）。
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import pytest


def _load_gpl_scan():
    """按路径加载 `scripts/gpl_scan.py`（`scripts/` 不是包，不能 import）。"""
    path = Path(__file__).resolve().parents[2] / "scripts" / "gpl_scan.py"
    spec = importlib.util.spec_from_file_location("wb_gpl_scan", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


GPL = _load_gpl_scan()


def _kinds(findings) -> list[str]:
    return sorted(f.kind for f in findings)


def _rels(findings) -> list[str]:
    return sorted(f.rel for f in findings)


# ============================================================ 判据 1：名字 token


def test_a_clean_tree_reports_nothing(tmp_path: Path) -> None:
    """干净目录必须零命中——这条是所有「有牙」用例的对照物。"""
    root = tmp_path / "clean"
    (root / "_internal").mkdir(parents=True)
    (root / "_internal" / "keepme.pyd").write_bytes(b"\x00" * 32)
    (root / "README.md").write_text("nothing to see here\n", encoding="utf-8")

    assert GPL.scan_for_gpl(root) == []


def test_an_empty_libx264_dll_is_caught_by_its_name_alone(tmp_path: Path) -> None:
    """空文件也要命中：判据是**名字**，不是内容。

    这条是「扫描器有没有牙」的最小证据。若扫描器只靠内容扫，一个 0 字节的
    `libx264-1.dll` 会整片滑过去，而真实包里 GPL dll 是被打包器改过名的概率很高。
    """
    root = tmp_path / "pkg"
    root.mkdir()
    (root / "libx264-1.dll").write_bytes(b"")

    hits = GPL.scan_for_gpl(root)

    assert _rels(hits) == ["libx264-1.dll"]
    assert _kinds(hits) == ["bin_name"]
    assert "x264" in hits[0].detail


@pytest.mark.parametrize("name", ["libx265.dll", "gpl.dll", "libxvidcore.dll", "LIBX264.DLL"])
def test_every_binary_name_token_is_caught_case_insensitively(tmp_path: Path, name: str) -> None:
    """`x265` / `gpl` / `libxvid` 与大小写变体都要命中。"""
    root = tmp_path / "pkg"
    root.mkdir()
    (root / name).write_bytes(b"")

    hits = GPL.scan_for_gpl(root)

    assert _kinds(hits) == ["bin_name"]


def test_a_python_file_named_like_a_gpl_word_is_not_flagged(tmp_path: Path) -> None:
    """判据 1 的扫描域是**二进制扩展名**。

    `yt_dlp/extractor/tarangplus.py`（真文件 9,018 B）文件名里带 `n-gpl`，
    v1 把它当成 GPL 二进制报了。它是纯 Python 提取器，与许可无关。
    这里用同名字造夹具，钉住「名字 token 不看 .py」。
    """
    root = tmp_path / "pkg"
    root.mkdir()
    (root / "tarangplus.py").write_text("class TarangPlusBaseIE:\n    pass\n", encoding="utf-8")

    assert GPL.scan_for_gpl(root) == []


# ============================================================ 判据 2：路径 token


def test_the_av_libs_directory_is_caught_for_every_file_in_it(tmp_path: Path) -> None:
    """`av.libs/` 是整类依赖，进去的每个文件都算，不看扩展名。"""
    root = tmp_path / "_internal" / "av.libs"
    root.mkdir(parents=True)
    (root / "libx264-165.dll").write_bytes(b"")
    (root / "zlib1.dll").write_bytes(b"")

    hits = GPL.scan_for_gpl(tmp_path)

    # `rel` 是相对被扫根目录的，libx264 那条同时按名字与路径命中 ⇒ 2 条 finding / 同一文件。
    assert sorted({f.rel for f in hits}) == [
        "_internal/av.libs/libx264-165.dll",
        "_internal/av.libs/zlib1.dll",
    ]
    assert _kinds(hits) == ["bin_name", "path_token", "path_token"]
    x264 = [f for f in hits if f.path.name == "libx264-165.dll"]
    assert {f.kind for f in x264} == {"bin_name", "path_token"}


def test_the_pyav_package_directory_is_caught(tmp_path: Path) -> None:
    """`_internal/av/` 是 PyAV 本体（真包里有 50+ 个 .pyd），同样整棵算。"""
    root = tmp_path / "_internal" / "av" / "video"
    root.mkdir(parents=True)
    (root / "frame.pyd").write_bytes(b"")

    hits = GPL.scan_for_gpl(tmp_path)

    assert _rels(hits) == ["_internal/av/video/frame.pyd"]
    assert _kinds(hits) == ["path_token"]


def test_libavcodec_and_libavutil_are_not_flagged(tmp_path: Path) -> None:
    """**裸 `av` 会误伤 LGPL FFmpeg 的合法组件。**

    `libavcodec` / `libavformat` / `libavutil` 都是 LGPL FFmpeg 的正规库名。
    路径 token 用带分隔符的 `/av/` 与 `av.libs` 就是为了放过它们；
    若有人把 token 改回裸 `av`，这两条会红。
    """
    root = tmp_path / "_internal"
    root.mkdir()
    (root / "libavcodec-62.dll").write_bytes(b"")
    (root / "libavutil-59.dll").write_bytes(b"")
    (root / "libavformat-62.dll").write_bytes(b"")

    assert GPL.scan_for_gpl(tmp_path) == []


def test_webview2_loader_and_python_runtime_are_caught_but_runtimeconfig_is_not(
    tmp_path: Path,
) -> None:
    """`WebView2Loader` / `Python.Runtime` 属于必须剔除的那一侧。

    同时钉住 `python.runtime` 后面必须跟非字母数字——否则
    `Python.Runtime.deps.json` 会命中、而 `python.runtimeconfig.json` 不该被当成同一件事。
    （实包里两个文件都有，前者确实该报，后者是 .NET 运行时配置。）
    """
    native = tmp_path / "_internal" / "webview" / "lib" / "runtimes" / "win-x64" / "native"
    native.mkdir(parents=True)
    (native / "WebView2Loader.dll").write_bytes(b"")

    runtime = tmp_path / "_internal" / "pythonnet" / "runtime"
    runtime.mkdir(parents=True)
    (runtime / "Python.Runtime.dll").write_bytes(b"")
    (runtime / "Python.Runtime.deps.json").write_text("{}", encoding="utf-8")

    config = tmp_path / "_internal"
    (config / "python.runtimeconfig.json").write_text("{}", encoding="utf-8")

    hits = GPL.scan_for_gpl(tmp_path)

    assert _rels(hits) == [
        "_internal/pythonnet/runtime/Python.Runtime.deps.json",
        "_internal/pythonnet/runtime/Python.Runtime.dll",
        "_internal/webview/lib/runtimes/win-x64/native/WebView2Loader.dll",
    ]
    assert "python.runtimeconfig.json" not in _rels(hits)


# ============================================================ 判据 3：lgpl 放行


def test_a_file_named_lgpl_is_always_passed(tmp_path: Path) -> None:
    """文件名含 `lgpl` 一律放行——LGPL 版 ffmpeg 正是随包分发的那一份。

    判据顺序上必须先判这一条：`lgpl` 自己的 `gpl` 子串会撞上判据 1。
    """
    root = tmp_path / "ffmpeg" / "bin"
    root.mkdir(parents=True)
    (root / "LGPL-ffmpeg.exe").write_bytes(b"\x00" * 16)
    (root / "lgpl-notice.txt").write_text("LGPL v3\n", encoding="utf-8")

    assert GPL.scan_for_gpl(tmp_path) == []


def test_the_same_name_without_lgpl_is_caught(tmp_path: Path) -> None:
    """对照组：把 `lgpl` 去掉，同形状的文件必须报。否则上面那条是恒真。"""
    root = tmp_path / "ffmpeg" / "bin"
    root.mkdir(parents=True)
    (root / "gpl-ffmpeg.exe").write_bytes(b"\x00" * 16)

    hits = GPL.scan_for_gpl(tmp_path)

    assert _rels(hits) == ["ffmpeg/bin/gpl-ffmpeg.exe"]
    assert _kinds(hits) == ["bin_name"]


# ============================================================ 判据 4：内容扫描


def test_a_dll_containing_the_gpl_licence_string_is_caught(tmp_path: Path) -> None:
    """二进制里出现 `GNU General Public License` 就是 GPL 证据，哪怕名字干净。"""
    root = tmp_path / "_internal"
    root.mkdir()
    (root / "innocent.dll").write_bytes(b"\x00" * 8 + b"GNU General Public License" + b"\x00" * 8)

    hits = GPL.scan_for_gpl(tmp_path)

    assert _rels(hits) == ["_internal/innocent.dll"]
    assert _kinds(hits) == ["content"]
    assert "GNU General Public License" in hits[0].detail


def test_a_dll_containing_enable_gpl_is_caught(tmp_path: Path) -> None:
    """`--enable-gpl` 是 FFmpeg 的编译开关，出现在二进制里就等于这份是 GPL 构建。"""
    root = tmp_path / "bin"
    root.mkdir()
    (root / "ffmpeg.exe").write_bytes(b"configuration: --enable-gpl --enable-libx264\x00")

    hits = GPL.scan_for_gpl(tmp_path)

    assert _rels(hits) == ["bin/ffmpeg.exe"]
    assert _kinds(hits) == ["content"]


def test_the_lgpl_licence_string_is_not_the_gpl_licence_string(tmp_path: Path) -> None:
    """`GNU **Lesser** General Public License` 不含 `GNU General Public License`。

    LGPL ffmpeg 的 `-L` 文本就长这样，如果这条不成立，随包分发的 LGPL ffmpeg
    会被自己的许可声明判成 GPL。
    """
    root = tmp_path / "bin"
    root.mkdir()
    (root / "ffmpeg.exe").write_bytes(
        b"GNU Lesser General Public License as published by the Free Software Foundation"
    )

    assert GPL.scan_for_gpl(root) == []


def test_a_text_file_listing_third_party_licences_is_not_flagged(tmp_path: Path) -> None:
    """判据 4 的扫描域是二进制扩展名。

    现读 `desktop/sidecar/_internal` 下有 **4 个纯文本**合法携带
    `GNU General Public License`（cv2 与 numpy 的 LICENSE-3RD-PARTY、
    onnxruntime 的 ThirdPartyNotices 等）——它们是在**列出**第三方许可。
    放开扩展名就是 4 条假阳性。
    """
    root = tmp_path / "_internal" / "numpy-2.5.4.dist-info" / "licenses"
    root.mkdir(parents=True)
    (root / "LICENSE.txt").write_text(
        "This product includes software under the GNU General Public License v2.\n",
        encoding="utf-8",
    )

    assert GPL.scan_for_gpl(root) == []


def test_a_token_spanning_a_read_chunk_boundary_is_still_found(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """分块读必须留重叠，否则跨块边界的 token 会漏。

    把块大小压到 16 字节、让 token 正好骑在边界上——不重叠就找不到。
    """
    monkeypatch.setattr(GPL, "_CHUNK", 16)
    monkeypatch.setattr(GPL, "_OVERLAP", 4)

    root = tmp_path / "bin"
    root.mkdir()
    token = b"--enable-gpl"
    # 让 token 从第 16 字节开始：前 15 字节填充，第 16 字节正好是下一块的开头。
    (root / "ffmpeg.exe").write_bytes(b"\x00" * 15 + token + b"\x00" * 4)

    hits = GPL.scan_for_gpl(tmp_path)

    assert _rels(hits) == ["bin/ffmpeg.exe"]
    assert _kinds(hits) == ["content"]


# ============================================================ 遍历与参数


def test_a_missing_root_returns_nothing_instead_of_raising(tmp_path: Path) -> None:
    """「目录不在」与「目录干净」是两件事：函数返回空，由调用方自己判存在性。"""
    assert GPL.scan_for_gpl(tmp_path / "does-not-exist") == []


def test_the_walk_skips_build_caches_and_vcs(tmp_path: Path) -> None:
    """`.git` / `node_modules` / `__pycache__` 不是产品面，整棵跳过。"""
    root = tmp_path / "pkg"
    for name in (".git", "node_modules", "__pycache__", ".venv"):
        sub = root / name
        sub.mkdir(parents=True)
        (sub / "libx264-1.dll").write_bytes(b"")
    (root / "real").mkdir()
    (root / "real" / "ok.txt").write_text("x", encoding="utf-8")

    assert GPL.scan_for_gpl(root) == []


def test_the_cli_exits_one_on_a_hit_and_zero_on_a_clean_tree(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """CLI 契约：0 干净 / 1 有命中 / 2 一个可扫目录都没有。"""
    clean = tmp_path / "clean"
    clean.mkdir()
    (clean / "ok.txt").write_text("x", encoding="utf-8")

    assert GPL.main(["--root", str(clean)]) == 0
    assert "零 GPL 命中" in capsys.readouterr().out

    dirty = tmp_path / "dirty"
    dirty.mkdir()
    (dirty / "libx265.dll").write_bytes(b"")

    assert GPL.main(["--root", str(dirty)]) == 1
    assert "libx265.dll" in capsys.readouterr().err

    assert GPL.main(["--root", str(tmp_path / "nope")]) == 2


# ============================================================ 执行面：LGPL 判据


def _encoders_table(*names: str) -> str:
    """按真 `ffmpeg -encoders` 的形状拼一张表（含图例与分隔线）。"""
    legend = [
        "Encoders:",
        " V..... = Video",
        " A..... = Audio",
        " -----",
    ]
    rows = [f" V....D {name:<20} some description" for name in names]
    return "\n".join(legend + rows) + "\n"


def test_the_verdict_passes_a_real_lgpl_encoder_table() -> None:
    """LGPL 构建的编码器表里没有 libx264/libx265，且 `-L` 是 Lesser 版。"""
    verdict = GPL._lgpl_verdict(
        "ffmpeg.exe",
        "GNU Lesser General Public License as published by the Free Software Foundation",
        "ffmpeg version n9.1 Copyright (c) 2000-2026",
        _encoders_table("libopenh264", "h264_mf", "mpeg4"),
    )

    assert verdict.ok is True
    assert verdict.license_has_lesser is True
    assert verdict.version_has_enable_gpl is False
    assert verdict.encoders_have_x26x is False


def test_the_verdict_fails_when_the_encoder_table_lists_libx264() -> None:
    """真 GPL 构建的编码器表里会出现 libx264。"""
    verdict = GPL._lgpl_verdict(
        "ffmpeg.exe",
        "GNU Lesser General Public License",
        "ffmpeg version 7.0",
        _encoders_table("libx264", "libx265", "h264_mf"),
    )

    assert verdict.ok is False
    assert verdict.encoders_have_x26x is True
    assert "libx264 或 libx265" in verdict.detail


def test_the_verdict_ignores_disable_flags_in_the_configuration_line() -> None:
    """**踩过的坑**：`-encoders` 输出末尾带 configuration 行，LGPL 构建在那里逐字写着
    `--disable-libx264 --disable-libx265`。

    第一版判据写成 `"libx264" in encoders_text`，对真 LGPL 包直接判红。
    这条用同形状的 configuration 行钉住「只看编码器名」。
    """
    text = _encoders_table("libopenh264", "h264_mf") + (
        "  configuration: --disable-libx264 --disable-libx265 --disable-libxvid"
        " --enable-libopenh264\n"
    )

    verdict = GPL._lgpl_verdict("ffmpeg.exe", "GNU Lesser General Public License", "v", text)

    assert verdict.encoders_have_x26x is False
    assert verdict.ok is True


def test_the_verdict_fails_when_the_build_has_enable_gpl() -> None:
    """`--enable-gpl` 出现在 `-version` 里就是 GPL 构建，与编码器表无关。"""
    verdict = GPL._lgpl_verdict(
        "ffmpeg.exe",
        "GNU General Public License",
        "configuration: --enable-gpl --enable-libx264",
        _encoders_table("h264_mf"),
    )

    assert verdict.ok is False
    assert verdict.version_has_enable_gpl is True
    assert verdict.license_has_lesser is False


def test_the_encoder_parser_ignores_the_legend_lines() -> None:
    """图例行 ` V..... = Video` 的第二个词是 `=`，不能被当成编码器名。

    第一版按「行首空格 + 第二列」解析，图例全被收进来（实测得到 3 个 `=`）。
    """
    names = GPL._encoder_names(_encoders_table("libopenh264", "h264_mf"))

    assert names == ["libopenh264", "h264_mf"]


def test_the_probe_reports_a_missing_binary_instead_of_raising(tmp_path: Path) -> None:
    """探针遇到不存在的 exe 要返回 `ok=False`，不抛。"""
    verdict = GPL.probe_lgpl_ffmpeg(tmp_path / "nope.exe")

    assert verdict.ok is False
    assert "不存在" in verdict.detail


# ============================================================ 真样本（构建残留）


_REPO = Path(__file__).resolve().parents[2]
_S1_FFMPEG = (
    _REPO
    / "build"
    / "accept"
    / "phase2_s1"
    / "lgpl-ffmpeg"
    / "ffmpeg-n9.1-10-g918444b930-win64-lgpl-9.1"
    / "bin"
    / "ffmpeg.exe"
)
_REAL_PYAV_X264 = (
    _REPO
    / "desktop"
    / "sidecar"
    / "_internal"
    / "av.libs"
    / "libx264-165-0f71f37cf3f3ee0e2ecac2b06829e9ff.dll"
)


@pytest.mark.skipif(
    not _S1_FFMPEG.is_file(),
    reason="需要 S1 的 LGPL FFmpeg 缓存（build/accept/phase2_s1），干净检出时不在",
)
def test_the_real_lgpl_ffmpeg_passes_the_probe() -> None:
    """真样本：S1 缓存里那份 BtbN LGPL ffmpeg.exe 必须过三读数。

    这条不依赖任何合成文本，是「探针在真二进制上不误判」的唯一证据。
    """
    verdict = GPL.probe_lgpl_ffmpeg(_S1_FFMPEG)

    assert verdict.ok is True, verdict
    assert verdict.license_has_lesser is True
    assert verdict.version_has_enable_gpl is False
    assert verdict.encoders_have_x26x is False


# ============================================================ CI 工作流不许自写第二份判据


_WORKFLOW = _REPO / ".github" / "workflows" / "build-windows.yml"


def test_the_ci_workflow_does_not_reimplement_the_encoder_check() -> None:
    """CI 的 LGPL 那一步只准调用本模块，不许再自己写一份三面判据。

    事故形状（S3 实测）：workflow 原先写

        $encoders = (& $ff -encoders 2>&1 | Out-String)
        if ($encoders -match 'libx264|libx265') { exit 1 }

    这是对 ffmpeg -encoders 的**整段输出**做裸子串匹配，而 BtbN 的 LGPL 构建恰好在末尾
    configuration 行逐字打印 --disable-libx264 --disable-libx265。现读读数：该输出
    16,615 字符、-match 返回 **True** ⇒ 一份**明确禁用**了 x264 的合规构建被判成
    「含 GPL 编码器」。**越合规的包越红**，本步在 CI 上是 100% 假红。

    这条钉的是「同一判据只有一份实现」：表格解析那套只许住在本模块，workflow 必须调
    scripts/gpl_scan.py --ffmpeg-dir。

    扫描域收成「非注释行」：解释这个坑的注释里必然会出现那段旧写法，把注释也算进去
    就等于逼着下一个删掉唯一的解释（与 AGENTS.md 那条字面量禁令同口径）。
    """
    assert _WORKFLOW.is_file(), f"workflow 不在：{_WORKFLOW}"
    code_lines = [
        line
        for line in _WORKFLOW.read_text(encoding="utf-8").splitlines()
        if not line.lstrip().startswith("#")
    ]
    code = "\n".join(code_lines)

    # 旧写法的两根骨头：抓 -encoders 输出、对它做裸子串匹配。
    assert "-encoders" not in code, (
        "workflow 的非注释行里又出现了对 ffmpeg -encoders 的直接调用；"
        "三面判据只许走 scripts/gpl_scan.py --ffmpeg-dir（表格解析只有一份）"
    )
    assert "libx264|libx265" not in code, (
        "workflow 的非注释行里又出现了 libx264|libx265 的裸正则；"
        "configuration 行里的 --disable-libx264 会让它 100% 假红"
    )

    # 正向那一半：必须真的在调那个入口，否则上面两条会因「整步被删」而恒真。
    assert "scripts/gpl_scan.py --root" in code, (
        "workflow 里没有调用 scripts/gpl_scan.py --root … —— "
        "LGPL 合规实测这一步被删掉了，不是被修好了"
    )
    assert "--ffmpeg-dir" in code, "workflow 调了 gpl_scan.py 却没给 --ffmpeg-dir，执行探针不会跑"


def test_the_workflow_preflight_lists_every_path_it_references() -> None:
    """前置检查的路径清单必须盖住 workflow 引用的每一个仓内文件。

    事故形状：清单里写着「16 条路径」而清单实际 17 条，且 scripts/gpl_scan.py 被
    LGPL 那一步引用却不在清单里 —— 这类清单一旦漂移，「本 workflow 引用的仓库路径
    逐条存在」这句话就是假的，缺文件时会静默失效。

    判据用**清单自己的长度**对账，不钉字面量：以后加路径不用改这条用例。
    """
    yaml = pytest.importorskip("yaml")
    doc = yaml.safe_load(_WORKFLOW.read_text(encoding="utf-8"))
    steps = doc["jobs"]["build"]["steps"]

    preflight = next(
        (s for s in steps if "本 workflow 引用的仓库路径逐条存在" in str(s.get("name", ""))),
        None,
    )
    assert preflight is not None, "找不到路径前置检查那一步"

    body = preflight["run"]
    required = [
        line.strip().rstrip(",").strip("'")
        for line in body.splitlines()
        if line.strip().startswith("'")
    ]
    required = [r for r in required if r]
    assert len(required) >= 17, f"路径清单只有 {len(required)} 条：{required}"

    whole = _WORKFLOW.read_text(encoding="utf-8")
    for script in (
        "scripts/gpl_scan.py",
        "scripts/build_desktop_release.py",
        "scripts/accept_desktop_package.py",
        "scripts/check_colors.py",
        "scripts/link_bili_scribe.py",
    ):
        assert script in whole, f"{script} 不在 workflow 里"
        assert script in required, f"{script} 被 workflow 引用，却没进前置检查的路径清单"

    # 那句回显不许再写死条数：写死就会像这次一样与清单脱节。
    assert "16 条路径" not in body, (
        "前置检查的回显又写死了「16 条路径」；应改成 $($required.Count)，让它永远等于清单长度"
    )
    assert "$($required.Count)" in body, "前置检查的回显没有用 $($required.Count) 现取清单长度"


@pytest.mark.skipif(
    not _REAL_PYAV_X264.is_file(),
    reason="需要 desktop/sidecar 构建残留（PyAV 的 av.libs），干净检出时不在",
)
def test_the_real_pyav_libx264_binary_is_caught() -> None:
    """真样本：PyAV wheel 带进来的 `libx264-165-*.dll` 必须命中。

    这是唯一能证明扫描器在**真 GPL 二进制**上有牙的用例——四条假夹具再绿也替不了它。
    """
    hits = GPL.scan_for_gpl(_REAL_PYAV_X264.parents[1])

    # 扫的是 `_internal`，所以 rel 里没有 `_internal/` 前缀。
    assert "av.libs/libx264-165-0f71f37cf3f3ee0e2ecac2b06829e9ff.dll" in _rels(hits)
    kinds = {f.kind for f in hits if f.path == _REAL_PYAV_X264}
    assert kinds == {"bin_name", "path_token"}
    # 同目录的 libx265 也必须在（gate-runner 实测 12,830,720 B）。
    assert "av.libs/libx265-ee9d492f3fb55d0a3b564bb1bf4f6822.dll" in _rels(hits)
