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
        "mcp_bind": [],
        "mcp": [],
    }
    monkeypatch.setattr(sidecar_entry, "_hide_console_children", lambda: seen["hide"].append(True))
    monkeypatch.setattr(sidecar_entry, "_bind_stdio", lambda: seen["bind"].append(True))
    monkeypatch.setattr(sidecar_entry, "_ensure_streams", lambda: seen["ensure"].append(True))
    monkeypatch.setattr(sidecar_entry, "_bind_mcp_stdio", lambda: seen["mcp_bind"].append(True))
    monkeypatch.setattr(sidecar_entry, "_run_mcp", lambda argv: (seen["mcp"].append(argv), 0)[1])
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


def test_mcp_binds_both_directions_and_keeps_its_own_argparse(calls):
    """`--mcp` 必须早于 `_ensure_streams()`，且**两个方向**都要绑。

    这条与上面三条是同一族，但它的失效现场最难查：把 stdout 接进日志文件之后，
    JSON-RPC 应答一条都出不去，客户端看到的是「连上了、不发话、也不报错」；
    而让 argparse 先解析的现场是 `unrecognized arguments: --mcp` 直接 rc=2 ——
    两种都不会有任何产品日志，只能靠这条用例分辨。

    断言 `mcp_bind`（不是 `bind`）是刻意的：`_bind_stdio()` 只绑写出的两个 fd，
    少了 stdin 那条腿，服务端就从 fd 0 读不到任何请求。两者互换是静默的。
    """
    rc = sidecar_entry.main(["--mcp", "--config", "C:/tmp/workbench.json"])
    assert rc == 0
    assert calls["mcp_bind"] == [True], "MCP 的 stdio 是双向的，只绑写端等于读不到请求"
    assert calls["mcp"] == [["--config", "C:/tmp/workbench.json"]], "argv 必须原样透传"
    assert calls["ensure"] == [], "把 stdout 接进日志文件，JSON-RPC 应答就再也出不去"
    assert calls["bind"] == [], "_bind_stdio() 不绑 stdin，不能拿它顶替"
    assert calls["pipe"] == [] and calls["check"] == [] and calls["roles"] == []


def test_mcp_without_config_still_dispatches(calls):
    """`--config` 是可选的：配置由 `mcp_server` 自己按默认路径找。

    这条防的是「把 --config 写成必需参数」——那样每个 MCP 客户端都得先知道
    配置文件在哪，而默认路径本来就是产品自己的知识。
    """
    rc = sidecar_entry.main(["--mcp"])
    assert rc == 0
    assert calls["mcp"] == [[]]
    assert calls["mcp_bind"] == [True]


def test_the_mcp_dispatch_returns_whatever_the_server_returned(calls, monkeypatch):
    """退出码必须**透传**，不能一律归一成 0。

    现场：`mcp_server.main()` 因为参数错返回 2，而入口把它抹成 0 —— 客户端看到
    「正常退出」，把一次启动失败当成「服务端主动下线」，于是自动重连、再失败，循环。
    """
    monkeypatch.setattr(sidecar_entry, "_run_mcp", lambda argv: 3)
    assert sidecar_entry.main(["--mcp"]) == 3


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


def test_the_spec_hiddenimports_name_only_the_crispasr_engine(monkeypatch, tmp_path):
    """`hiddenimports` 只许点名 CrispASR 那一套。

    Batch 3 把 onnx_utils / whisper / parakeet / qwen3 / qwen3_aligner 全删了。
    留着它们不会让构建失败（PyInstaller 对 hidden import 缺失只打警告），但会让
    构建日志刷一片 `hidden import not found`，把真正的缺失项淹掉——那才是
    「打包能过、运行才崩」这类事故最贵的地方。
    """
    scope = _exec_spec(monkeypatch, tmp_path)
    hidden = set(scope["a"].kwargs["hiddenimports"])
    for name in (
        "video_workbench.workers.asr_engines.base",
        "video_workbench.workers.asr_engines.crispasr",
        "video_workbench.workers.asr_engines.crispasr_parser",
        "video_workbench.workers.asr_engines.lid",
        "video_workbench.infra.crispasr_runtime",
        "video_workbench.infra.http_download",
    ):
        assert name in hidden, f"hiddenimports 缺 {name}：实际 {sorted(hidden)}"
    for retired in (
        "video_workbench.workers.asr_engines.onnx_utils",
        "video_workbench.workers.asr_engines.whisper",
        "video_workbench.workers.asr_engines.parakeet",
        "video_workbench.workers.asr_engines.qwen3",
        "video_workbench.workers.asr_engines.qwen3_aligner",
    ):
        assert retired not in hidden, f"hiddenimports 还锁着已删除的模块 {retired}"


def test_the_spec_excludes_the_retired_engines(monkeypatch, tmp_path):
    """`excludes` 必须挡住退役引擎——这是「包凭空变胖」唯一能挡的地方。

    它们已从 requirements 与代码里删除，但升级用户的 venv 里常留着历史安装，
    PyInstaller 的依赖分析会照样把它们拖进包。**没有任何代码 import 它们，所以
    功能测试全绿**，只有安装包体积悄悄 +400 MB。
    """
    scope = _exec_spec(monkeypatch, tmp_path)
    excludes = set(scope["a"].kwargs["excludes"])
    for name in (
        "faster_whisper",
        "ctranslate2",
        "onnxruntime",
        "sherpa_onnx",
        "tokenizers",
        "torch",
        "torchaudio",
    ):
        assert name in excludes, f"excludes 里少了 {name}：实际 {sorted(excludes)}"


def test_the_spec_bans_the_on_demand_runtime_from_the_package(monkeypatch, tmp_path):
    """`crispasr.exe` 必须在第二道过滤的禁项里。

    CrispASR 严格按需下载到 `models_root/runtimes/crispasr/`（带 SHA-256 校验）。
    主包里出现它就是「装了就有、没装也能用 CPU」这条承诺变成两套互相矛盾的现实，
    而且安装包凭空多 36 MB exe + 几十 MB ggml DLL。
    """
    scope = _exec_spec(monkeypatch, tmp_path)
    banned = scope["_BANNED_SUBSTRINGS"]
    for needle in ("faster_whisper", "ctranslate2", "onnxruntime", "sherpa_onnx", "tokenizers"):
        assert needle in banned, f"_BANNED_SUBSTRINGS 少了退役引擎 {needle}"
    assert "crispasr.exe" in banned, "_BANNED_SUBSTRINGS 少了 crispasr.exe 防偷渡条款"


# ============================================================ 体积报告的落点不许写错


_REPO_ROOT = Path(__file__).resolve().parents[2]
_BUILD_RELEASE = _REPO_ROOT / "scripts" / "build_desktop_release.py"


# ============================================================ cv2 与合规文档防漂移


_ACCEPT_SCRIPT = _REPO_ROOT / "scripts" / "accept_desktop_package.py"
_REQUIREMENTS = _REPO_ROOT / "requirements-wb.txt"
_WORKFLOW = _REPO_ROOT / ".github" / "workflows" / "build-windows.yml"


def _accept_module():
    """按文件路径加载 `scripts/accept_desktop_package.py`，不走包导入。

    `scripts/` 不是包（没有 `__init__.py`），而 `import scripts.accept_desktop_package`
    在别的机器上会因为 `scripts` 与第三方同名包打架。按路径加载最稳，也顺手证明
    这个文件能被单独 import（它顶层只做 `REPO = Path(__file__).parents[1]` 这类常量）。
    """
    import importlib.util

    spec = importlib.util.spec_from_file_location("wb_accept_desktop_package", _ACCEPT_SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# ------------------------------------------------------------ 声明面：两条声明不许掉


def test_the_requirements_declare_the_headless_opencv():
    """`requirements-wb.txt` 必须声明 headless 版 opencv。

    钉 `opencv-python-headless` 而不是 `opencv-python`：后者拖 `cv2` 的 GUI 依赖
    （Qt/GTK），在无窗口的 sidecar 里装得进去但用不上，还把包撑大几十 MB。
    """
    lines = [
        line.split("#", 1)[0].strip()
        for line in _REQUIREMENTS.read_text(encoding="utf-8").splitlines()
    ]
    declared = [line for line in lines if line.lower().startswith("opencv-python-headless")]
    assert declared, f"requirements-wb.txt 里没有 opencv-python-headless；实际：{lines}"
    assert any(">=" in item or "==" in item for item in declared), (
        f"声明没钉版本下限，等于随便装一个：{declared}"
    )
    assert not [line for line in lines if line.lower().startswith("opencv-python=")], (
        "混进了带 GUI 的 opencv-python：它与 headless 版装同一个 import 名，会互相覆盖"
    )


def test_the_workflow_verifies_the_cv2_import_and_the_packaged_cv2_dir():
    """CI 两处都必须提到 cv2：装依赖后的 import 校验 + sidecar 内容门禁。

    少了第一处，干净 runner 上 pip 没装上 cv2 也能一路绿到打包末尾；
    少了第二处，cv2 装上了但 spec 没把它收进包，sidecar 在用户机器上照样崩。
    """
    text = _WORKFLOW.read_text(encoding="utf-8")
    assert "import PyInstaller, yt_dlp, cv2" in text, (
        "「安装 Python 依赖」那一步的 import 校验没带 cv2"
    )
    assert "cv2.__version__" in text, "import 校验没打印 cv2 版本，读数里看不出装的是哪一个"
    assert "_internal/cv2" in text, "「15b Sidecar 内容门禁」没校验随包 cv2 目录"
    assert "Filter '*.pyd'" in text, "sidecar 门禁没校验 cv2 目录里有 .pyd（空壳目录会漏过）"


def test_the_workflow_import_check_covers_the_crispasr_modules():
    """CI 的 import 校验必须点名两个**本项目自己的**模块。

    第三方包少一个，`pip install -r requirements-wb.txt` 会当场红；但本项目模块是
    自家代码，删漏了 pip 一句话都不会说。`crispasr_runtime` 在 service 与 engine
    两侧都用，`asr_engines.crispasr` 是唯一引擎——这两条断了，打包出来的 sidecar
    能起、能连、`--check` 绿，只有真点转录才炸。
    """
    text = _WORKFLOW.read_text(encoding="utf-8")
    assert "video_workbench.infra.crispasr_runtime" in text, "CI import 校验没覆盖 crispasr_runtime"
    assert "video_workbench.workers.asr_engines.crispasr" in text, (
        "CI import 校验没覆盖 asr_engines.crispasr"
    )


def test_the_workflow_no_longer_checks_the_retired_engines():
    """CI 里不许再有旧引擎的 import 或内容门禁。

    Batch 3 之后它们连 requirements 都不在了，留一行 `import faster_whisper` 会让
    干净 runner 上 `pip install -r requirements-wb.txt` 之后**当场红**——而且红在
    「安装依赖」那一步，看起来像 requirements 写错了，实际是 CI 忘了跟着改。
    """
    text = _WORKFLOW.read_text(encoding="utf-8")
    for retired in ("faster_whisper", "ctranslate2", "onnxruntime", "sherpa_onnx", "tokenizers"):
        # 注释里允许提到（解释「为什么不再需要」），只禁**代码行**。
        code_lines = [line for line in text.splitlines() if not line.lstrip().startswith("#")]
        hits = [line for line in code_lines if retired in line]
        # 反偷渡门禁**必须**提到这些名字（那是它要拦的东西），所以只在
        # 「既提到又不像门禁」的行上红：门禁行的特征是带 legacyDirs / -match。
        suspicious = [
            line
            for line in hits
            if "legacyDirs" not in line and "-match" not in line and "in $legacyDirs" not in line
        ]
        assert not suspicious, f"CI 里还有把 {retired} 当依赖用的行：{suspicious}"


# ------------------------------------------------------------ 判据 A：cv2 在位锁


def test_the_cv2_gate_passes_when_the_native_module_is_packaged(tmp_path):
    """绿：`_internal/cv2` 在，且里面有 .pyd。"""
    module = _accept_module()
    cv2_dir = tmp_path / "sidecar" / "_internal" / "cv2"
    cv2_dir.mkdir(parents=True)
    (cv2_dir / "cv2.cp312-win_amd64.pyd").write_bytes(b"\x00fake-pyd")
    ok, note = module.check_sidecar_cv2(tmp_path / "sidecar")
    assert ok is True, note
    assert "cv2.cp312-win_amd64.pyd" in note, f"说明里没点名那个 .pyd：{note}"


def test_the_cv2_gate_fails_when_the_directory_is_missing(tmp_path):
    """红一：连 `_internal/cv2` 都没有（spec 静默跳过 opencv 的形状）。"""
    module = _accept_module()
    (tmp_path / "sidecar" / "_internal").mkdir(parents=True)
    ok, note = module.check_sidecar_cv2(tmp_path / "sidecar")
    assert ok is False, "目录不存在却判通过 —— 这条判据没有牙"
    assert "_internal" in note and "cv2" in note, f"说明没指出缺的是哪个目录：{note}"


# ------------------------------------------ 判据 A2：反偷渡双门禁（Batch 5）


def test_the_clean_gate_passes_on_a_clean_sidecar(tmp_path):
    """绿：只有 cv2 与业务代码，既无退役引擎也无按需底座。"""
    module = _accept_module()
    sidecar = tmp_path / "sidecar"
    (sidecar / "_internal" / "cv2").mkdir(parents=True)
    (sidecar / "_internal" / "cv2" / "cv2.cp312-win_amd64.pyd").write_bytes(b"\x00pyd")
    (sidecar / "_internal" / "video_workbench").mkdir(parents=True)
    (sidecar / "VideoWorkbenchSidecar.exe").write_bytes(b"MZ")
    ok, note = module.check_sidecar_crispasr_clean(sidecar)
    assert ok is True, note
    assert "无旧引擎残留" in note and "无按需底座" in note, note


def test_the_clean_gate_fails_on_any_retired_engine_directory(tmp_path):
    """红一：五个退役引擎目录，任意一个在就红，且说明里点名是哪一个。"""
    module = _accept_module()
    for name in module.LEGACY_ENGINE_DIRS:
        sidecar = tmp_path / name
        (sidecar / "_internal" / name).mkdir(parents=True)
        ok, note = module.check_sidecar_crispasr_clean(sidecar)
        assert ok is False, f"{name} 在包里却没红"
        assert name in note, f"说明里没点名 {name}：{note}"


def test_the_clean_gate_fails_on_a_loose_legacy_native_library(tmp_path):
    """红二：**只判目录会漏这一层。**

    PyInstaller 的 hook 有时把 pyd/dll 直接摊到 `_internal/` 根下而不建子目录。
    那时目录判据全绿，但 `_sherpa_onnx.cp312-win_amd64.pyd` 就躺在根下——
    import 会成功（pyd 运行时才加载），只有真跑才炸。
    """
    module = _accept_module()
    sidecar = tmp_path / "sidecar"
    internal = sidecar / "_internal"
    internal.mkdir(parents=True)
    (internal / "_sherpa_onnx.cp312-win_amd64.pyd").write_bytes(b"\x00pyd")
    ok, note = module.check_sidecar_crispasr_clean(sidecar)
    assert ok is False, "散落在 _internal 根下的旧引擎原生库没被判出来"
    assert "_sherpa_onnx" in note, note


def test_the_clean_gate_fails_when_the_on_demand_runtime_is_smuggled_in(tmp_path):
    """红三：`crispasr.exe` / `ggml-vulkan.dll` / `ggml-cpu.dll` 一个都不许在。

    三个文件都测一遍：只钉 `crispasr.exe` 会让「exe 没被收但 DLL 被收了」这种
    半偷渡漏过——而那种包里 exe 缺失、DLL 白占几十 MB，比全收还难查。
    """
    module = _accept_module()
    for name in module.ON_DEMAND_RUNTIME_FILES:
        sidecar = tmp_path / ("s_" + name)
        (sidecar / "_internal" / "cv2").mkdir(parents=True)
        (sidecar / "nested" / "deep").mkdir(parents=True)
        # 埋在两层子目录里：递归遍历才抓得到。
        (sidecar / "nested" / "deep" / name).write_bytes(b"MZ")
        ok, note = module.check_sidecar_crispasr_clean(sidecar)
        assert ok is False, f"{name} 被偷渡进包却没红"
        assert name in note, f"说明里没点名 {name}：{note}"


def test_the_clean_gate_requires_the_internal_directory(tmp_path):
    """控制组：连 `_internal/` 都没有时必须红——「没东西可查」不等于「干净」。

    没有这一条，一个空目录会返回「无残留、无底座」的绿，而那种绿恰好是
    「sidecar 压根没被收进包」的形状。
    """
    module = _accept_module()
    ok, note = module.check_sidecar_crispasr_clean(tmp_path / "empty")
    assert ok is False
    assert "_internal" in note, note


def test_the_accept_script_records_the_clean_gate_result():
    """主验收流程必须把这条判据的结论记进 `artifacts`。

    只在函数里 return 而不记，等于「红了也没人看得见」：验收报告里那一条是空的，
    发布记录也就没有「这次打过这道门」的证据。
    """
    text = _ACCEPT_SCRIPT.read_text(encoding="utf-8")
    assert 'artifacts["sidecar_crispasr_clean"]' in text
    assert 'check_sidecar_crispasr_clean(resources / "sidecar")' in text
    # 旧的两条正向锁不许回来：它们会让人以为 sherpa / tokenizers 还是依赖。
    assert "def check_sidecar_sherpa" not in text, "退役的正向锁又被加回来了"
    assert "def check_sidecar_tokenizers" not in text, "退役的正向锁又被加回来了"


def test_the_build_script_reuses_the_clean_gate(tmp_path):
    """构建脚本必须复用同一个判据函数，不许写第二份 glob。

    两份实现的必然结局是漂移：验收脚本改了、构建脚本没改，于是本地 `--check` 绿、
    发布前验收红（或反过来）。
    """
    text = _BUILD_RELEASE.read_text(encoding="utf-8")
    assert "check_sidecar_crispasr_clean" in text
    assert "check_sidecar_sherpa" not in text, "构建脚本还调着退役的 sherpa 判据"
    assert "check_sidecar_tokenizers" not in text, "构建脚本还调着退役的 tokenizers 判据"
    for name in ("faster_whisper", "ctranslate2", "sherpa_onnx", "onnxruntime", "tokenizers"):
        assert name in text, f"FORBIDDEN_INTERNAL_DIRS 少了 {name}"


def test_the_cv2_gate_fails_when_the_directory_holds_no_pyd(tmp_path):
    """红二：目录在，但里面没有 .pyd（只剩 `__init__.py` 的空壳）。

    这个形状最容易被放过：`Path.exists()` 判目录在就算过，于是「装了但没收到原生模块」
    被当成「装好了」。
    """
    module = _accept_module()
    cv2_dir = tmp_path / "sidecar" / "_internal" / "cv2"
    cv2_dir.mkdir(parents=True)
    (cv2_dir / "__init__.py").write_text("", encoding="utf-8")
    ok, note = module.check_sidecar_cv2(tmp_path / "sidecar")
    assert ok is False, "空壳目录（无 .pyd）被判通过 —— 人脸追踪在用户机器上会崩"
    assert ".pyd" in note, f"说明没提 .pyd：{note}"


# ------------------------------------------------------------ 判据 B：合规文档字节同步


def _make_docs(root: Path, payload: bytes) -> None:
    """在 `root` 下写三份同名同内容的合规文档。"""
    root.mkdir(parents=True, exist_ok=True)
    for name in ("THIRD_PARTY_NOTICES.md", "LICENSE", "SECURITY.md"):
        (root / name).write_bytes(payload)


def test_the_compliance_gate_passes_when_all_three_are_byte_identical(tmp_path):
    """绿：三份都与仓库根原始字节一致。"""
    module = _accept_module()
    repo_root = tmp_path / "repo"
    resources = tmp_path / "resources"
    payload = b"# notices\r\nline with CRLF\n"
    _make_docs(repo_root, payload)
    _make_docs(resources, payload)
    rows = module.check_compliance_docs_sync(repo_root, resources)
    assert [name for name, _ok, _note in rows] == [
        "THIRD_PARTY_NOTICES.md",
        "LICENSE",
        "SECURITY.md",
    ], f"顺序/名单不对：{rows}"
    assert all(ok for _name, ok, _note in rows), rows
    assert all("一致" in note for _name, _ok, note in rows), rows


def test_the_compliance_gate_fails_on_a_single_byte_change(tmp_path):
    """红一：只改 1 个字节，必须红，且红的那一行点出文件名。"""
    module = _accept_module()
    repo_root = tmp_path / "repo"
    resources = tmp_path / "resources"
    payload = b"# notices\nthird party licenses\n"
    _make_docs(repo_root, payload)
    _make_docs(resources, payload)
    (resources / "THIRD_PARTY_NOTICES.md").write_bytes(b"# notices\nthird party licenseS\n")
    rows = module.check_compliance_docs_sync(repo_root, resources)
    failed = [(name, note) for name, ok, note in rows if not ok]
    assert [name for name, _note in failed] == ["THIRD_PARTY_NOTICES.md"], (
        f"只改了 THIRD_PARTY_NOTICES.md，红的不该是别的：{rows}"
    )
    assert "字节不一致" in failed[0][1], f"说明没说清是字节差异：{failed[0][1]}"


def test_the_compliance_gate_fails_when_one_doc_is_missing(tmp_path):
    """红二：随包缺 SECURITY.md（electron-builder 的 extraResources 掉了那一行）。"""
    module = _accept_module()
    repo_root = tmp_path / "repo"
    resources = tmp_path / "resources"
    payload = b"# doc\n"
    _make_docs(repo_root, payload)
    _make_docs(resources, payload)
    (resources / "SECURITY.md").unlink()
    rows = module.check_compliance_docs_sync(repo_root, resources)
    failed = [(name, note) for name, ok, note in rows if not ok]
    assert [name for name, _note in failed] == ["SECURITY.md"], f"实际红的：{rows}"
    assert "缺" in failed[0][1], f"说明没指出是缺失：{failed[0][1]}"


def test_the_compliance_gate_reads_raw_bytes_so_a_crlf_only_change_is_red(tmp_path):
    """自证：CRLF 与 LF 的差别必须算「不一致」。

    这条专门盯实现方式：判据若用 `read_text()`，Python 会把 `\r\n` 折成 `\n`，
    于是「只换了行尾」的文件被算成相同 ⇒ 真漂移洗成假绿。写这条是为了让
    将来有人把 `open(p, 'rb')` "简化" 成 `read_text()` 时当场红。
    """
    module = _accept_module()
    repo_root = tmp_path / "repo"
    resources = tmp_path / "resources"
    _make_docs(repo_root, b"# doc\nline\n")
    _make_docs(resources, b"# doc\r\nline\r\n")
    rows = module.check_compliance_docs_sync(repo_root, resources)
    assert all(not ok for _name, ok, _note in rows), (
        f"只差行尾被判成一致 —— 判据在用 read_text() 归一化：{rows}"
    )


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
