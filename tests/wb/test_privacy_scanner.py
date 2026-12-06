"""防回流隐私门禁的牙齿与活仓守卫（Phase 4 S1，任务 D）。

`scripts/scan_privacy.py` 是「脱敏之后又长回来」的唯一机械闸，所以这个文件钉三件事：

1. **每类违规都真的会红**：逐条在 `tmp_path` 造脏样本，断言 `rc=1` 且
   `PRIVACY_VIOLATIONS > 0`。同时断言 `PRIVACY_FILES_SCANNED` 等于夹具写下的文件数 ——
   否则「红了」可能红在扫描域根本没读到夹具上（空域被读成 PASS 是同族失效方式，
   扫描器自己有一条空域 fail-closed，这里再加一道来自夹具侧的计数锁）。
2. **合法占位符不误报**：`C:\\Users\\demo`、`/home/user`、`sk-mock-...` 这些是文档与
   测试的正常写法，扫成违规只会逼人给真值开豁免。
3. **活仓此刻是 0 违规**：对当前仓库真跑一遍。这条是门禁本身的自证，也是交付读数
   的机器版 —— 谁把敏感串写回去，这条先红。

字面量构造约定：本文件自己也在扫描域里（`git ls-files` 会列出它），所以脏样本的字面量
一律**拼接构造**，不写成裸串。写裸串就得给自己开豁免，而「扫描器/其测试豁免自己」
正是这类门禁最常见的失效方式 —— 下面 `test_the_scanner_needs_no_self_exemption`
把这条钉成断言。

跑法：``.venv/Scripts/python.exe -m pytest tests/wb/test_privacy_scanner.py -q -p no:randomly``
"""

from __future__ import annotations

import importlib.util
import re
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "scripts" / "scan_privacy.py"

# ── 脏样本字面量：全部拼接构造，本文件在扫描域里也不会自击 ──────────────────
USERNAME = "b1" + "596"
INTERNAL_REPO_DIR = "videoworkbench" + "\uff08" + "dsh" + "\uff09"
INTERNAL_WORKDIR = "\u89c6\u9891\u5185\u5bb9\u603b\u7ed3"
AGENT_STATE_DIR = "." + "ds" + "h" + "/" + "memory"
TOOL_AGENT = "work" + "buddy"
TOOL_GIT = "niu" + "git"
TOOL_GATEWAY = "mag" + "pie"
GATEWAY_PORT = "127.0.0.1:" + "3425"
PROXY_PORT = "127.0.0.1:" + "7897"
REAL_HOME = "C:" + "\\" + "Users" + "\\" + "real" + "name"
FAKE_OPENAI = "sk-" + "A1b2C3d4E5f6G7h8I9j0K1l2"
FAKE_GITHUB = "ghp_" + "Z9y8X7w6V5u4T3s2R1q0P9o8"
FAKE_COOKIE = "SESSDATA=" + "realtoken1234567"
# 哨兵假值：扫描器明文放行的那几种写法，用来验"同一行里哨兵不许把后面的真值一起放行"。
SENTINEL_OPENAI = "sk-" + "mock" + "-" + "0123456789abcdef"
SENTINEL_COOKIE = "SESSDATA=" + "abc123def456"

#: 违规规则名 -> 一行能命中它的脏样本。键就是扫描器输出的 `[rule]` 名。
DIRTY_SAMPLES = {
    "personal-username": 'note = "' + USERNAME + '"',
    "internal-repo-dir": 'path = "' + INTERNAL_REPO_DIR + '\\repo"',
    "internal-workdir": 'root = "' + INTERNAL_WORKDIR + '"',
    "agent-state-dir": 'cfg = "' + AGENT_STATE_DIR + '/x.md"',
    "internal-tool": 'agent = "' + TOOL_AGENT + '"',
    "internal-port": 'gateway = "http://' + GATEWAY_PORT + '/v1"',
    "home-path": 'db = "' + REAL_HOME + '\\.video-workbench\\wb.db"',
    "credential-openai": 'key = "' + FAKE_OPENAI + '"',
    "credential-github": 'token = "' + FAKE_GITHUB + '"',
    "credential-cookie": 'cookie = "' + FAKE_COOKIE + '"',
}


def _load_scanner():
    """按路径加载扫描器：它不是包，也不该为「能被 import」改结构。"""
    spec = importlib.util.spec_from_file_location("wb_scan_privacy_under_test", SCRIPT)
    assert spec is not None and spec.loader is not None, f"加载不到 {SCRIPT}"
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _run(scanner, capsys, root: Path) -> tuple[int, str]:
    code = scanner.main(["--root", str(root)])
    captured = capsys.readouterr()
    return code, captured.out + captured.err


def _summary(output: str) -> tuple[int, int]:
    """从汇总行读 (files_scanned, violations)。读不到就直接失败，不给默认值。"""
    found = re.search(r"PRIVACY_FILES_SCANNED=(\d+) PRIVACY_VIOLATIONS=(\d+)", output)
    assert found is not None, "汇总行缺失，扫描器没跑完：\n" + output
    return int(found.group(1)), int(found.group(2))


@pytest.mark.parametrize("rule", sorted(DIRTY_SAMPLES))
def test_each_violation_class_turns_the_gate_red(rule, tmp_path, capsys):
    """每一类违规都必须真的判红，并且红在扫描域真读到夹具的那一份上。"""
    sample = tmp_path / "dirty.py"
    sample.write_text(DIRTY_SAMPLES[rule] + "\n", encoding="utf-8")

    code, output = _run(_load_scanner(), capsys, tmp_path)
    scanned, violations = _summary(output)

    assert scanned == 1, "夹具没被扫到，这条牙齿是空的：\n" + output
    assert violations > 0, f"[{rule}] 没红：\n{output}"
    assert code == 1, f"[{rule}] 有违规却返回 {code}：\n{output}"
    assert "[" + rule + "]" in output, f"[{rule}] 报的不是这一类：\n{output}"


def test_a_clean_file_passes(tmp_path, capsys):
    """控制组：干净样本必须 PASS，否则上面十条「都红」可以靠恒红骗过去。"""
    (tmp_path / "clean.py").write_text("value = 1\n", encoding="utf-8")

    code, output = _run(_load_scanner(), capsys, tmp_path)
    scanned, violations = _summary(output)

    assert (scanned, violations, code) == (1, 0, 0), output
    assert "PASS" in output, output


def test_placeholder_homes_and_sentinel_keys_are_not_flagged(tmp_path, capsys):
    """占位路径与哨兵假密钥不许误报 —— 误报会逼人给真值开豁免。"""
    (tmp_path / "doc.md").write_text(
        "\n".join(
            [
                "Windows: C:\\Users\\demo\\app",
                "POSIX: /Users/example/app",
                "Linux: /home/user/app",
                "TeamCity: /Users/runneradmin/app",
                "key = sk-mock-0123456789abcdef",  # allow-secret-fixture
                "key = sk-LEAKTEST-0123456789abcdef",  # allow-secret-fixture
                "cookie = SESSDATA=abc123def456",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    code, output = _run(_load_scanner(), capsys, tmp_path)
    scanned, violations = _summary(output)

    assert scanned == 1, output
    assert violations == 0, "占位符被误判：\n" + output
    assert code == 0, output


@pytest.mark.parametrize(
    ("rule", "sentinel", "real"),
    [
        ("credential-openai", SENTINEL_OPENAI, FAKE_OPENAI),
        ("credential-cookie", SENTINEL_COOKIE, FAKE_COOKIE),
    ],
)
def test_a_sentinel_earlier_on_the_line_does_not_mask_a_real_secret(
    rule, sentinel, real, tmp_path, capsys
):
    """同一行里"先举例、后真值"必须红，而且红在真值上。

    旧写法对每条规则只取 `pattern.search()` 的第一条：第一个命中是哨兵假值时
    `continue` 掉，**整行后面的真凭据一起被放行**。文档里"例：`sk-mock-...`，
    实际填 `sk-<24位>`"就是这种形状 —— 一句示例能把真值藏进去。
    """
    (tmp_path / "note.md").write_text(
        "例：" + sentinel + " 实际填 " + real + "\n",
        encoding="utf-8",
    )

    code, output = _run(_load_scanner(), capsys, tmp_path)
    scanned, violations = _summary(output)

    assert scanned == 1, "夹具没被扫到：\n" + output
    assert violations >= 1, f"[{rule}] 哨兵把同行的真值放行了：\n{output}"
    assert code == 1, f"[{rule}] 有违规却返回 {code}：\n{output}"
    assert "[" + rule + "]" in output, f"[{rule}] 报的不是这一类：\n{output}"
    assert real in output, f"[{rule}] 报出来的不是真值：\n{output}"


def test_the_exemption_is_per_rule_not_per_file(tmp_path, capsys):
    """路径豁免只免指定的那几条规则，不免整份文件。

    旧 pywebview 壳的「接入本机网关」是已发布功能，S1 红线不许动，所以按路径免
    `internal-tool` / `internal-port`；同一份文件里的用户名、凭据、主目录路径
    照样要红。写成整份文件放行就等于给自己留后门。
    """
    exempt = tmp_path / "video_workbench" / "web" / "js" / "pages"
    exempt.mkdir(parents=True)
    (exempt / "settings.js").write_text(
        'const gateway = "' + TOOL_GATEWAY + '";\n',
        encoding="utf-8",
    )

    code, output = _run(_load_scanner(), capsys, tmp_path)
    assert (code, _summary(output)[1]) == (0, 0), "豁免路径里的工具名该被放行：\n" + output

    # 同一条工具名放到不豁免的路径上必须红；再往豁免文件里塞一条凭据也必须红。
    (exempt / "settings.js").write_text(
        'const gateway = "' + TOOL_GATEWAY + '";\n' + 'const k = "' + FAKE_OPENAI + '";\n',
        encoding="utf-8",
    )
    (tmp_path / "plain.js").write_text(
        'const gateway = "' + TOOL_GATEWAY + '";\n',
        encoding="utf-8",
    )

    code, output = _run(_load_scanner(), capsys, tmp_path)
    scanned, violations = _summary(output)

    assert scanned == 2, output
    assert code == 1, output
    assert violations == 2, "豁免面比规则宽了：\n" + output
    assert "[credential-openai]" in output, output
    assert "plain.js:1: [internal-tool]" in output, output


def test_an_empty_scan_domain_is_not_a_pass(tmp_path, capsys):
    """空扫描域必须 fail-closed：`--root` 拼错时旧写法会算出 0 违规然后 PASS。"""
    code, output = _run(_load_scanner(), capsys, tmp_path)
    scanned, violations = _summary(output)

    assert scanned == 0 and violations == 0, output
    assert code == 1, "空域被读成 PASS 了：\n" + output
    assert "FAIL" in output, output


def test_the_scanner_needs_no_self_exemption():
    """扫描器不给自己开豁免 —— 它就在扫描域里，豁免自己等于闸对自身失效。"""
    scanner = _load_scanner()
    assert not any("scan_privacy" in key for key in scanner._ALLOWED_RULES), (
        "扫描器把自己写进了路径豁免表：" + repr(sorted(scanner._ALLOWED_RULES))
    )


def test_the_live_repository_is_clean_right_now(capsys):
    """活仓守卫：当前仓库 0 违规。这条红就是有人把敏感串写回去了。"""
    code, output = _run(_load_scanner(), capsys, REPO)
    scanned, violations = _summary(output)

    assert scanned > 0, "扫描域为空，活仓守卫不成立：\n" + output
    assert violations == 0, "活仓有违规：\n" + output
    assert code == 0, output
