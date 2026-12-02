# -*- coding: utf-8 -*-
"""Deterministically render desktop/tests/evidence/M6/report.md from e2e-metrics.json."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
DESKTOP = HERE.parent.parent
REPO = DESKTOP.parent
METRICS = DESKTOP / "tests" / "evidence" / "M6" / "e2e-metrics.json"
REPORT = DESKTOP / "tests" / "evidence" / "M6" / "report.md"
SCREENSHOT_ROOT = REPO / "docs" / "screenshots" / "desktop-pro-m6"
EXPECTED_SCREENSHOTS = 15
EXPECTED_CONFIGS = 4


def fail(message: str) -> None:
    print("[gen_report] " + message)
    raise SystemExit(1)


def load_metrics() -> dict[str, Any]:
    if not METRICS.is_file():
        fail("metrics not found: " + str(METRICS))
    try:
        data = json.loads(METRICS.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        fail("metrics is not JSON: " + str(exc))
    if not isinstance(data, dict):
        fail("metrics root must be an object")
    return data


def check_metrics(data: dict[str, Any]) -> None:
    screenshots = data.get("screenshots")
    if not isinstance(screenshots, list) or len(screenshots) != EXPECTED_SCREENSHOTS:
        fail("screenshots count must be " + str(EXPECTED_SCREENSHOTS))
    sha = (data.get("readings") or {}).get("sha256") or {}
    before = sha.get("before") if isinstance(sha, dict) else None
    if not isinstance(before, dict) or len(before) != EXPECTED_CONFIGS:
        fail("sha256.before must contain " + str(EXPECTED_CONFIGS) + " configs")
    for row in screenshots:
        file = row.get("file") if isinstance(row, dict) else ""
        if not file:
            fail("screenshot row missing file")
        path = REPO / file
        if not path.is_file():
            fail("screenshot missing on disk: " + file)


def table_row(values: list[Any]) -> str:
    return "| " + " | ".join(str(value).replace("|", "\\|") for value in values) + " |"


def render(data: dict[str, Any]) -> str:
    checks = data.get("checks") or []
    screenshots = data.get("screenshots") or []
    blocked = data.get("blocked") or []
    console_errors = data.get("console_errors") or []
    readings = data.get("readings") or {}
    sha = readings.get("sha256") or {}
    before = sha.get("before") or {}
    after = sha.get("after") or {}
    passed = [item for item in checks if item.get("pass")]
    failed = [item for item in checks if not item.get("pass")]
    lines: list[str] = []
    lines.append("# M6 真窗 E2E 与截图报告")
    lines.append("")
    lines.append("执行者：qa-e2e-parity-implementer（M6-3）  ")
    lines.append("生成时间（metrics）：" + str(data.get("generated_at", "")) + "  ")
    lines.append(
        "判定：" + str(data.get("verdict", "")) + "（exit=" + str(data.get("exit_code", "")) + "）"
    )
    lines.append("")
    lines.append("## 汇总")
    lines.append("")
    lines.append(table_row(["指标", "读数"]))
    lines.append(table_row(["---", "---"]))
    lines.append(table_row(["checks", len(checks)]))
    lines.append(table_row(["passed", len(passed)]))
    lines.append(table_row(["failed", len(failed)]))
    lines.append(table_row(["blocked", len(blocked)]))
    lines.append(table_row(["consoleErrors", len(console_errors)]))
    lines.append(table_row(["screenshots", len(screenshots)]))
    lines.append("")
    lines.append("## 检查明细")
    lines.append("")
    lines.append(table_row(["组", "检查项", "结果", "读数"]))
    lines.append(table_row(["---", "---", "---", "---"]))
    for item in checks:
        detail = item.get("detail")
        lines.append(
            table_row(
                [
                    item.get("group", ""),
                    item.get("name", ""),
                    "PASS" if item.get("pass") else "FAIL",
                    json.dumps(detail, ensure_ascii=False),
                ]
            )
        )
    lines.append("")
    lines.append("## 截图")
    lines.append("")
    lines.append(table_row(["文件名", "路径", "宽高", "字节"]))
    lines.append(table_row(["---", "---", "---", "---"]))
    for row in screenshots:
        path = REPO / str(row.get("file", ""))
        size = os.stat(path).st_size if path.is_file() else -1
        lines.append(
            table_row(
                [
                    row.get("name", ""),
                    row.get("file", ""),
                    str(row.get("width", "")) + "x" + str(row.get("height", "")),
                    size,
                ]
            )
        )
    lines.append("")
    lines.append("## 真实配置 sha256（启动前 / 退出后）")
    lines.append("")
    lines.append(table_row(["配置", "启动前", "退出后", "一致"]))
    lines.append(table_row(["---", "---", "---", "---"]))
    for label in before:
        lines.append(
            table_row(
                [
                    label,
                    before.get(label, ""),
                    after.get(label, ""),
                    "YES" if before.get(label) == after.get(label) else "NO",
                ]
            )
        )
    lines.append("")
    lines.append("## BLOCKED")
    lines.append("")
    if blocked:
        for item in blocked:
            lines.append("- " + json.dumps(item, ensure_ascii=False))
    else:
        lines.append("无")
    lines.append("")
    lines.append("## 控制台错误")
    lines.append("")
    if console_errors:
        for item in console_errors:
            lines.append("- " + json.dumps(item, ensure_ascii=False))
    else:
        lines.append("无")
    lines.append("")
    return "\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--check", action="store_true", help="compare report.md with generated content"
    )
    args = parser.parse_args()
    data = load_metrics()
    check_metrics(data)
    expected = render(data)
    if args.check:
        if not REPORT.is_file():
            fail("report.md not found")
        actual = REPORT.read_text(encoding="utf-8")
        if actual == expected:
            print(
                "[gen_report] CHECK PASS: report.md matches e2e-metrics.json and disk screenshots"
            )
            return
        actual_lines = actual.splitlines()
        expected_lines = expected.splitlines()
        for index in range(max(len(actual_lines), len(expected_lines))):
            left = actual_lines[index] if index < len(actual_lines) else "<missing>"
            right = expected_lines[index] if index < len(expected_lines) else "<missing>"
            if left != right:
                print("[gen_report] LINE " + str(index + 1) + " MISMATCH")
                print("  report: " + left)
                print("  expect: " + right)
                break
        raise SystemExit(1)
    REPORT.write_text(expected, encoding="utf-8")
    print("[gen_report] WROTE " + str(REPORT))


if __name__ == "__main__":
    main()
