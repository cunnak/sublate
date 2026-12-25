"""守住 pytest 的 basetemp 收尾清理与 retention 配置，防止再次堆积 GB 级临时目录。"""

from __future__ import annotations

import configparser
import os
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2]
CONFTEST_PATH = ROOT / "tests" / "wb" / "conftest.py"
PYTEST_INI = ROOT / "pytest.ini"


def _run_child_pytest(basetemp: Path, *, should_pass: bool, keep_env: bool = False) -> int:
    work = Path(tempfile.mkdtemp(prefix="wb-basetemp-guard-"))
    try:
        conftest_code = (
            "import importlib.util\n"
            f"_spec = importlib.util.spec_from_file_location('wb_conftest', r'{CONFTEST_PATH}')\n"
            "_mod = importlib.util.module_from_spec(_spec)\n"
            "_spec.loader.exec_module(_mod)\n"
            "pytest_sessionfinish = _mod.pytest_sessionfinish\n"
        )
        (work / "conftest.py").write_text(conftest_code, encoding="utf-8")
        body = "    assert True\n" if should_pass else "    assert False, 'intentional failure'\n"
        (work / "test_probe.py").write_text(
            "import os, stat\n"
            "def test_probe(tmp_path):\n"
            "    ro = tmp_path / 'readonly.txt'\n"
            "    ro.write_text('x', encoding='utf-8')\n"
            "    os.chmod(ro, stat.S_IREAD)\n"
            f"{body}",
            encoding="utf-8",
        )
        env = dict(os.environ)
        env.pop("WB_KEEP_BASETEMP", None)
        if keep_env:
            env["WB_KEEP_BASETEMP"] = "1"
        proc = subprocess.run(
            [
                sys.executable,
                "-m",
                "pytest",
                "-c",
                str(PYTEST_INI),
                str(work / "test_probe.py"),
                "--basetemp",
                str(basetemp),
                "-q",
            ],
            cwd=str(work),
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
        )
        return proc.returncode
    finally:
        shutil.rmtree(work, ignore_errors=True)


def _force_cleanup(path: Path) -> None:
    if not path.exists():
        return

    def _on_err(func, p, _exc):
        try:
            os.chmod(p, stat.S_IWRITE | stat.S_IREAD)
            func(p)
        except OSError:
            pass

    if sys.version_info >= (3, 12):
        shutil.rmtree(path, onexc=lambda f, p, e: _on_err(f, p, e))
    else:
        shutil.rmtree(path, onerror=_on_err)


def test_pytest_ini_sets_failed_retention_policy():
    cfg = configparser.ConfigParser()
    cfg.read(PYTEST_INI, encoding="utf-8")
    assert cfg.get("pytest", "tmp_path_retention_policy") == "failed"
    assert cfg.get("pytest", "tmp_path_retention_count") == "1"


def test_passing_run_removes_explicit_basetemp_including_readonly_files():
    parent = Path(tempfile.mkdtemp(prefix="wb-basetemp-parent-"))
    base = parent / "explicit-base"
    try:
        rc = _run_child_pytest(base, should_pass=True)
        assert rc == 0
        assert not base.exists(), f"全绿退出后 basetemp 仍未回收：{base}"
    finally:
        _force_cleanup(parent)


def test_failing_run_preserves_basetemp_for_debugging():
    parent = Path(tempfile.mkdtemp(prefix="wb-basetemp-parent-"))
    base = parent / "explicit-base-fail"
    try:
        rc = _run_child_pytest(base, should_pass=False)
        assert rc == 1
        assert base.exists(), f"失败退出时应保留 basetemp 供排查：{base}"
    finally:
        _force_cleanup(parent)


def test_keep_basetemp_env_preserves_passing_basetemp():
    parent = Path(tempfile.mkdtemp(prefix="wb-basetemp-parent-"))
    base = parent / "explicit-base-keep"
    try:
        rc = _run_child_pytest(base, should_pass=True, keep_env=True)
        assert rc == 0
        assert base.exists(), f"设置 WB_KEEP_BASETEMP=1 时应保留 basetemp：{base}"
    finally:
        _force_cleanup(parent)


def test_sessionfinish_refuses_to_delete_repo_root(monkeypatch):
    from tests.wb import conftest as wb_conftest

    monkeypatch.delenv("WB_KEEP_BASETEMP", raising=False)
    fake_session = SimpleNamespace(
        config=SimpleNamespace(_tmp_path_factory=SimpleNamespace(_basetemp=ROOT))
    )
    wb_conftest.pytest_sessionfinish(fake_session, exitstatus=0)
    assert ROOT.exists()
