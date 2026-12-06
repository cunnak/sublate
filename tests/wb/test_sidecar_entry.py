"""专用 Sidecar 入口（`sidecar_entry.py`）的两类判据：零 webview，与派发顺序。

## 为什么要单独测这个入口

S3 的 Sidecar 与旧的 pywebview 桌面版**共用一套派发语义**，但依赖面被刻意切开：
Sidecar 排除了 `webview` / `pythonnet` / `clr_loader`。一旦有人为了"复用"在
`sidecar_entry.py` 里 `from video_workbench import desktop`，或者顺手加一句
`import webview`，打包当场就炸——而且炸在构建机上，不在开发机（开发机装着 webview）。

所以这里两道锁：

1. **AST 锁**：解析 `sidecar_entry.py` 的真实 import 节点，断言不出现 `webview`、
   不出现 `bili_scribe` 的任何子模块。不用字符串 grep —— 模块 docstring 里就写着
   "`import webview`" 这个词（作为解释），字符串匹配会被自己的注释骗到。
2. **子进程锁**：真的起一个子进程，先 `sys.modules["webview"] = None` 再 import。
   这是唯一能证明「即使 webview 根本装不上也能跑」的方式；进程内 import 做不到
   （测试模块自己已经被 collection 过一轮了）。

## 派发顺序为什么值得钉

`_bind_stdio()` 与 `_ensure_streams()` 是互斥的两条路：前者把 stdout 接回真句柄
（子进程协议要它），后者把 stdout 接进日志文件（窗口程序要它）。搞反的现场是
「下载结束但父进程收不到进度行」——跑得通、看不出错、只是产物永远不出现。
`--sidecar-pipe` 更特殊：它的输出语义属于 Named Pipe，两边都不该接管。
"""

from __future__ import annotations

import ast
import json
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from video_workbench import sidecar_entry  # noqa: E402

SOURCE = ROOT / "video_workbench" / "sidecar_entry.py"


# ============================================================ 锁一：AST


def _imported_modules(tree: ast.AST) -> set[str]:
    """把一份 AST 里所有被 import 的名字摊平（含函数体内的延迟 import）。

    §from X import y§ 必须**同时**产出 §X§ 与 §X.y§：只收 §X§ 时，
    §from video_workbench import desktop§ 会伪装成一次无害的 §video_workbench§
    导入 —— 而它实际上把 §desktop.py§ 顶层那句 §import webview§ 一起拖了进来。
    这个漏洞是哨兵驱动先抓到、再回来补的（见交付里的牙齿读数）。
    """
    names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                names.add(alias.name)
        elif isinstance(node, ast.ImportFrom):
            if node.level:  # 相对 import：拼回绝对名，别让它从缝里漏掉
                base = "." * node.level + (node.module or "")
                names.add(base)
                names.update(base + "." + alias.name for alias in node.names)
            elif node.module:
                names.add(node.module)
                names.update(node.module + "." + alias.name for alias in node.names)
    return names


def _is_under(name: str, root: str) -> bool:
    return name == root or name.startswith(root + ".")


def test_the_entry_imports_no_webview_and_no_bili_scribe():
    """入口不许碰 webview / bili_scribe —— 那是旧桌面版与 vendored 原程序的依赖面。"""
    tree = ast.parse(SOURCE.read_text(encoding="utf-8"))
    names = _imported_modules(tree)
    assert names, "一个 import 都没解析出来，说明解析器本身坏了（别把空集当通过）"
    offenders = sorted(n for n in names if _is_under(n, "webview") or _is_under(n, "bili_scribe"))
    assert offenders == [], f"专用 Sidecar 入口引入了禁依赖：{offenders}"


def test_the_entry_does_not_import_the_pywebview_desktop_module():
    """连 `video_workbench.desktop` 也不行：它顶层就 `import webview`，等于绕回来。"""
    tree = ast.parse(SOURCE.read_text(encoding="utf-8"))
    names = _imported_modules(tree)
    assert not any(_is_under(n, "video_workbench.desktop") for n in names), (
        "sidecar_entry 不能 import video_workbench.desktop：那会把 webview 拖回来"
    )


def test_the_ast_helper_actually_sees_a_banned_import():
    """自证：把禁依赖塞进一段等价源码，上面的判据必须能抓到（否则是恒真断言）。

    四种写法都覆盖：§import X§、§from X import y§、§from X.sub import y§、
    以及"从包顶层取子模块"这一形（§from video_workbench import desktop§）。
    """
    probe = ast.parse(
        "import webview\n"
        "from bili_scribe.desktop import skin_window_bg\n"
        "from video_workbench import desktop\n"
    )
    names = _imported_modules(probe)
    offenders = sorted(n for n in names if _is_under(n, "webview") or _is_under(n, "bili_scribe"))
    assert offenders == ["bili_scribe.desktop", "bili_scribe.desktop.skin_window_bg", "webview"]
    assert any(_is_under(n, "video_workbench.desktop") for n in names), (
        "from video_workbench import desktop 必须被认出来，否则那条锁只挡得住一半写法"
    )


# ============================================================ 锁二：子进程


def test_the_entry_imports_with_webview_unavailable():
    """真的起进程：webview 在 `sys.modules` 里是 None（等于装了也导不进来）。"""
    code = (
        "import sys\n"
        "sys.modules['webview'] = None\n"
        "import video_workbench.sidecar_entry as m\n"
        "assert callable(m.main)\n"
        "assert sys.modules['webview'] is None, 'import 过程把 webview 换成真模块了'\n"
        "assert 'bili_scribe.desktop' not in sys.modules\n"
        "print('OK')\n"
    )
    proc = subprocess.run(
        [sys.executable, "-c", code],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=120,
    )
    assert proc.returncode == 0, f"stdout={proc.stdout!r} stderr={proc.stderr!r}"
    assert proc.stdout.strip().endswith("OK")


# ============================================================ 派发


@pytest.fixture
def calls(monkeypatch):
    """把五个子入口与两条流处理都换成记账函数，绝不起真进程。"""
    seen: dict[str, list] = {
        "hide": [],
        "bind": [],
        "ensure": [],
        "asr": [],
        "ytdlp": [],
        "check": [],
        "roles": [],
        "pipe": [],
    }
    monkeypatch.setattr(sidecar_entry, "_hide_console_children", lambda: seen["hide"].append(True))
    monkeypatch.setattr(sidecar_entry, "_bind_stdio", lambda: seen["bind"].append(True))
    monkeypatch.setattr(sidecar_entry, "_ensure_streams", lambda: seen["ensure"].append(True))
    monkeypatch.setattr(
        sidecar_entry, "_run_asr_worker", lambda argv: (seen["asr"].append(argv), 0)[1]
    )
    monkeypatch.setattr(
        sidecar_entry, "_run_ytdlp", lambda argv: (seen["ytdlp"].append(argv), 0)[1]
    )
    monkeypatch.setattr(sidecar_entry, "_check", lambda cfg=None: (seen["check"].append(cfg), 0)[1])
    monkeypatch.setattr(sidecar_entry, "_roles", lambda cfg=None: (seen["roles"].append(cfg), 0)[1])

    # serve_pipe 是函数体内 import 的，所以打在被 import 的那个模块上
    from video_workbench.app import sidecar as sidecar_mod

    monkeypatch.setattr(
        sidecar_mod, "serve_pipe", lambda pipe, cfg=None: (seen["pipe"].append((pipe, cfg)), 0)[1]
    )
    return seen


def test_asr_worker_binds_stdio_and_never_steals_the_pipe(calls):
    """`--asr-worker` 的 stdout 是父进程逐行读的协议通道，不许被日志接管。"""
    rc = sidecar_entry.main(["--asr-worker", "C:/tmp/spec.json"])
    assert rc == 0
    assert calls["asr"] == [["C:/tmp/spec.json"]]
    assert calls["bind"] == [True], "子进程入口必须把 stdout 接回真句柄"
    assert calls["ensure"] == [], "接进日志文件会让父进程永远收不到进度行"
    assert calls["hide"] == [True], "子进程黑窗口的补丁要在所有入口前打"
    assert calls["check"] == [] and calls["roles"] == [] and calls["pipe"] == []


def test_ytdlp_gets_the_rest_of_argv_verbatim(calls):
    """`--ytdlp` 后面是 yt-dlp 自己的参数，必须原样往下传（含 `--version` 这种）。"""
    rc = sidecar_entry.main(["--ytdlp", "--version"])
    assert rc == 0
    assert calls["ytdlp"] == [["--version"]]
    assert calls["bind"] == [True]
    assert calls["ensure"] == []
    assert calls["asr"] == []


def test_check_uses_log_streams_not_the_pipe(calls):
    """`--check` 是窗口程序的形态：没有控制台，输出要进日志文件。"""
    rc = sidecar_entry.main(["--check", "--config", "C:/tmp/workbench.json"])
    assert rc == 0
    assert calls["check"] == ["C:/tmp/workbench.json"], "--config 必须一路传进自检"
    assert calls["ensure"] == [True]
    assert calls["bind"] == [], "自检不该抢回真句柄（打包态根本没有真句柄）"
    assert calls["pipe"] == []


def test_roles_uses_log_streams(calls):
    rc = sidecar_entry.main(["--roles"])
    assert rc == 0
    assert calls["roles"] == [None]
    assert calls["ensure"] == [True]
    assert calls["bind"] == []


def test_sidecar_pipe_takes_neither_stream_path(calls):
    """管道模式的输出语义属于 Named Pipe：两条流处理都不许插手。"""
    rc = sidecar_entry.main(["--sidecar-pipe", "wb-rpc-1234-deadbeef", "--config", "C:/c.json"])
    assert rc == 0
    assert calls["pipe"] == [("wb-rpc-1234-deadbeef", "C:/c.json")]
    assert calls["bind"] == [], "抢占 stdout 只会在排障时制造第二个真相"
    assert calls["ensure"] == [], "同上：日志接管同样会制造第二个真相"


def test_no_arguments_prints_help_and_exits_two(calls, capsys):
    """无参不是崩溃，也不是启动服务：给用法 + 非零退出码。"""
    rc = sidecar_entry.main([])
    assert rc == 2
    assert calls["pipe"] == [] and calls["check"] == [] and calls["roles"] == []
    out = capsys.readouterr()
    assert "--sidecar-pipe" in (out.out + out.err)


# ============================================================ 结果出口


def test_emit_json_prints_and_names_the_file_by_argument(tmp_path, monkeypatch, capsys):
    """`--roles` 落 `wb-roles.json`、`--check` 落 `wb-check.json`，靠 `name` 参数分。"""
    fake_exe = tmp_path / "VideoWorkbenchSidecar.exe"
    fake_exe.write_bytes(b"")
    monkeypatch.setattr(sys, "executable", str(fake_exe))
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    path = sidecar_entry._emit_json({"ok": True, "what": "roles"}, name="wb-roles.json")
    assert path.endswith("wb-roles.json"), f"实际落点：{path}"
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    assert data == {"ok": True, "what": "roles"}
    assert json.loads(capsys.readouterr().out.strip()) == data, "打印与落盘必须是同一份载荷"


# ============================================================ 打包契约（spec）

SPEC = ROOT / "video_workbench_sidecar.spec"


class _StubAnalysis:
    """替身：只收参数，不做真分析（真分析要几分钟，且 t6 才跑整条发布链）。"""

    def __init__(self, scripts, **kwargs):  # noqa: ANN001, ANN003
        self.scripts = scripts
        self.kwargs = kwargs
        self.binaries = kwargs.get("binaries") or []
        self.datas = kwargs.get("datas") or []
        self.pure = []


class _StubCollector:
    def __init__(self, *args, **kwargs):  # noqa: ANN002, ANN003
        # 不写具名形参：§EXE(...)§ / §COLLECT(...)§ 自己也传 §name=§，具名形参会撞车
        self.args = args
        self.kwargs = kwargs


def _exec_spec(monkeypatch, tmp_path: Path) -> dict:
    """把 spec 当普通 Python 跑一遍，但把 PyInstaller 的注入名换成替身。

    这样能在**不构建**的前提下断言三件要紧事：入口文件是哪一个、名字叫什么、
    以及第二道硬过滤真的剔掉了 GPL/CUDA 那一类条目。
    """
    import types

    hooks = types.ModuleType("PyInstaller.utils.hooks")

    def _collect_all(name):
        # 故意混入三种该被剔掉的条目 + 一个该保留的，验证过滤是**按名字**生效的
        return (
            [],
            [
                ("cublas64_12.dll", "/x/cublas64_12.dll", "BINARY"),
                ("av.libs/libx264-164.dll", "/x/libx264-164.dll", "BINARY"),
                ("keepme.pyd", "/x/keepme.pyd", "BINARY"),
            ],
            [f"{name}.sub"],
        )

    hooks.collect_all = _collect_all
    hooks.collect_submodules = lambda name: [f"{name}.sub"]
    utils = types.ModuleType("PyInstaller.utils")
    utils.hooks = hooks
    pyi = types.ModuleType("PyInstaller")
    pyi.utils = utils
    monkeypatch.setitem(sys.modules, "PyInstaller", pyi)
    monkeypatch.setitem(sys.modules, "PyInstaller.utils", utils)
    monkeypatch.setitem(sys.modules, "PyInstaller.utils.hooks", hooks)

    captured: dict = {}

    def _record(kind):
        def _make(*args, **kwargs):  # noqa: ANN002, ANN003
            captured[kind] = {"args": args, "kwargs": kwargs}
            return _StubCollector(kind, *args, **kwargs)

        return _make

    scope = {
        "SPECPATH": str(ROOT),
        "Analysis": _StubAnalysis,
        "PYZ": _record("PYZ"),
        "EXE": _record("EXE"),
        "COLLECT": _record("COLLECT"),
        "__name__": "wb_sidecar_spec",
    }
    exec(compile(SPEC.read_text(encoding="utf-8"), str(SPEC), "exec"), scope)  # noqa: S102
    scope["_captured"] = captured
    return scope


def test_the_spec_points_at_the_sidecar_entry_not_the_webview_desktop(monkeypatch, tmp_path):
    """入口一旦退回 `desktop.py`，`excludes=["webview"]` 就只是空话。"""
    scope = _exec_spec(monkeypatch, tmp_path)
    analysis = scope["a"]
    assert [Path(p).name for p in analysis.scripts] == ["sidecar_entry.py"]


def test_the_spec_builds_a_windowless_artifact_named_sidecar(monkeypatch, tmp_path):
    """`console=False` 是硬要求：Electron 拉起子进程时不许闪黑窗。"""
    scope = _exec_spec(monkeypatch, tmp_path)
    exe = scope["_captured"]["EXE"]["kwargs"]
    assert exe["name"] == "VideoWorkbenchSidecar"
    assert exe["console"] is False
    assert Path(exe["icon"]).name == "icon.ico"
    assert Path(exe["manifest"]).name == "VideoWorkbench.manifest"
    assert scope["_captured"]["COLLECT"]["kwargs"]["name"] == "VideoWorkbenchSidecar"


def test_the_spec_ships_resources_but_not_the_pywebview_web_tree(monkeypatch, tmp_path):
    """界面归 Electron 壳；Python 侧没有任何地方读 `video_workbench/web`。"""
    scope = _exec_spec(monkeypatch, tmp_path)
    dests = [dest for _src, dest in scope["a"].datas]
    assert "video_workbench/resources" in dests, f"实际 datas 落点：{dests}"
    assert "video_workbench/web" not in dests, "Sidecar 不该背 web/：那是 pywebview 版的面"


def test_the_spec_excludes_the_gpl_and_dotnet_surface(monkeypatch, tmp_path):
    """`excludes` 管 Python 模块；这几个名字是零 GPL 面的硬要求，不许被"优化"掉。"""
    scope = _exec_spec(monkeypatch, tmp_path)
    excludes = set(scope["a"].kwargs["excludes"])
    for name in ("webview", "pythonnet", "clr_loader", "av"):
        assert name in excludes, f"excludes 里少了 {name}：实际 {sorted(excludes)}"


def test_the_spec_second_filter_drops_cuda_and_gpl_binaries(monkeypatch, tmp_path):
    """第二道硬过滤必须真的剔东西——替身喂进去的三条禁项一条都不许留。"""
    scope = _exec_spec(monkeypatch, tmp_path)
    kept = [Path(str(entry[0])).name for entry in scope["a"].binaries]
    assert kept, "过滤把该留的也剔了（空集不能算通过）"
    assert set(kept) == {"keepme.pyd"}, f"漏过禁项：{sorted(kept)}"


# ============================================================ 体积报告的落点不许写错


_REPO_ROOT = Path(__file__).resolve().parents[2]
_BUILD_RELEASE = _REPO_ROOT / "scripts" / "build_desktop_release.py"


def test_the_locales_size_is_measured_where_electron_builder_actually_puts_it() -> None:
    """locales 的落点是 win-unpacked/locales，不是 win-unpacked/resources/locales。

    事故形状（S3 实测）：`_size_block()` 原先把落点写成 WIN_UNPACKED/「resources」/「locales」，
    那个目录根本不存在 ⇒ `_tree_bytes()` 按约定返回 (0, 0) ⇒ 报告里 locales=0.0 MB。
    而同一时刻 win-unpacked/locales 里实实在在躺着 en-US.pak + zh-CN.pak（1,192,379 B）。

    这个读数的害处不是少报，是它**长得像瘦身成功**：S3 的瘦身项正好包含 locales，
    一个恒 0 的分项会被当成「把 51 MB 砍到 0」写进验收。

    钉两条：① 源码里量的是 WIN_UNPACKED/「locales」；② 报告带着 paks 名单，
    让「量到 0 份」和「量错地方」在读数上分得开（`_tree_bytes` 对不存在的目录返回 0，
    所以只看字节数永远分不开这两种）。
    """
    source = _BUILD_RELEASE.read_text(encoding="utf-8")
    code = "\n".join(line for line in source.splitlines() if not line.lstrip().startswith("#"))

    assert 'WIN_UNPACKED / "resources" / "locales"' not in code, (
        "体积报告又在量 win-unpacked/resources/locales —— 那个目录不存在，会恒得 0，"
        "赢来一个假的 locales 瘦身成功"
    )
    assert 'WIN_UNPACKED / "locales"' in code, "体积报告没有量 win-unpacked/locales"
    assert '"paks"' in code, "报告里没有 paks 名单；只有字节数时，量错落点（0）与真的 0 份分不开"
