"""Unit tests for scripts/check_file_sizes.py using isolated tmp_path fixtures."""

from __future__ import annotations

import importlib.util
from pathlib import Path

_SCRIPT_PATH = Path(__file__).resolve().parents[2] / "scripts" / "check_file_sizes.py"
_SPEC = importlib.util.spec_from_file_location("check_file_sizes", _SCRIPT_PATH)
assert _SPEC is not None and _SPEC.loader is not None
ratchet = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(ratchet)


def _write_lines(path: Path, count: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(f"x = {i}\n" for i in range(count)), encoding="utf-8")


def test_pass_on_file_at_ceiling(tmp_path: Path) -> None:
    _write_lines(tmp_path / "pkg" / "ok.py", 600)
    rc = ratchet.main(["--root", str(tmp_path)])
    assert rc == 0


def test_fail_on_new_file_over_ceiling(tmp_path: Path, capsys) -> None:
    _write_lines(tmp_path / "pkg" / "big.py", 601)
    rc = ratchet.main(["--root", str(tmp_path)])
    assert rc == 1
    err = capsys.readouterr().err
    assert "pkg/big.py" in err
    assert "Split" in err


def test_baseline_covered_file_at_limit_passes(tmp_path: Path) -> None:
    _write_lines(tmp_path / "pkg" / "legacy.py", 750)
    baseline = tmp_path / "scripts" / "file_size_baseline.txt"
    baseline.parent.mkdir(parents=True, exist_ok=True)
    baseline.write_text("pkg/legacy.py\t750\n", encoding="utf-8")

    assert ratchet.main(["--root", str(tmp_path)]) == 0


def test_baseline_covered_file_growing_by_one_fails(tmp_path: Path, capsys) -> None:
    _write_lines(tmp_path / "pkg" / "legacy.py", 751)
    baseline = tmp_path / "scripts" / "file_size_baseline.txt"
    baseline.parent.mkdir(parents=True, exist_ok=True)
    baseline.write_text("pkg/legacy.py\t750\n", encoding="utf-8")

    assert ratchet.main(["--root", str(tmp_path)]) == 1
    err = capsys.readouterr().err
    assert "pkg/legacy.py" in err
    assert "751" in err
    assert "750" in err


def test_deleted_and_shrunk_baseline_entries_pass_default_mode(tmp_path: Path) -> None:
    _write_lines(tmp_path / "pkg" / "shrunk.py", 650)
    baseline = tmp_path / "scripts" / "file_size_baseline.txt"
    baseline.parent.mkdir(parents=True, exist_ok=True)
    baseline.write_text("pkg/deleted.py\t800\npkg/shrunk.py\t750\n", encoding="utf-8")

    assert ratchet.main(["--root", str(tmp_path)]) == 0


def test_tighten_lowers_and_prunes_without_raising(tmp_path: Path) -> None:
    _write_lines(tmp_path / "pkg" / "shrunk.py", 640)
    _write_lines(tmp_path / "pkg" / "now_small.py", 500)
    _write_lines(tmp_path / "pkg" / "grew.py", 705)
    baseline = tmp_path / "scripts" / "file_size_baseline.txt"
    baseline.parent.mkdir(parents=True, exist_ok=True)
    baseline.write_text(
        "pkg/deleted.py\t900\n"
        "pkg/grew.py\t700\n"
        "pkg/now_small.py\t650\n"
        "pkg/shrunk.py\t720\n",
        encoding="utf-8",
    )

    rc = ratchet.main(["--root", str(tmp_path), "--tighten"])
    assert rc == 1  # grew.py still fails, and its limit must NOT be raised

    updated = ratchet.load_baseline(baseline)
    assert updated == {
        "pkg/grew.py": 700,
        "pkg/shrunk.py": 640,
    }


def test_fail_closed_on_empty_root(tmp_path: Path, capsys) -> None:
    rc = ratchet.main(["--root", str(tmp_path)])
    assert rc == 1
    out = capsys.readouterr().out
    assert "FILE_SIZE_RATCHET_VERDICT=FAIL" in out
    assert "FILE_SIZE_RATCHET_FILES=0" in out


def test_skips_vendor_and_byte_locked_paths(tmp_path: Path) -> None:
    _write_lines(tmp_path / "pkg" / "ok.py", 10)
    _write_lines(tmp_path / "third_party" / "bili-scribe" / "huge.py", 900)
    _write_lines(tmp_path / "video_workbench" / "web" / "vendor" / "lib.js", 900)
    _write_lines(tmp_path / "video_workbench" / "core" / "summary" / "roles.py", 900)

    assert ratchet.main(["--root", str(tmp_path)]) == 0
