#!/usr/bin/env python3
"""M5 report.md canonical generator.

Single source of truth:
  desktop/tests/evidence/M5/e2e-metrics.json

The generator reads the final metrics JSON, verifies the screenshot count,
reads every screenshot byte size with os.stat (never trusts the metrics copy),
and renders report.md.  --check validates the current report without writing.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
EVIDENCE_DIR = REPO / "desktop" / "tests" / "evidence" / "M5"
METRICS_PATH = EVIDENCE_DIR / "e2e-metrics.json"
REPORT_PATH = EVIDENCE_DIR / "report.md"

GROUP_NAMES = {
    "0-launch": "0 起窗",
    "0-fixture": "0 夹具",
    "A": "A 时间轴（Proxy / 缩放 / 时间码 / 飞梭）",
    "B": "B 历史栈跨步",
    "F7": "F7 字幕编辑历史",
    "C": "C 崩溃恢复",
    "D": "D 导出队列（HWENC 软解 / 更换目录 / 重试）",
    "E": "E 底栏硬件与诊断弹层",
    "F": "F 三皮肤双视口",
    "S": "S 真实配置隔离",
}


def _screenshot_actual_bytes(entry: dict) -> int:
    raw = str(entry.get("file") or "")
    path = Path(raw)
    if not path.is_absolute():
        path = REPO / path
    return os.stat(path).st_size


def render(data: dict) -> str:
    generated_at = str(data.get("generatedAt") or "")
    if not generated_at:
        raise ValueError("e2e-metrics.json missing generatedAt")
    duration_ms = data.get("durationMs")
    if duration_ms is None:
        raise ValueError("e2e-metrics.json missing durationMs")
    totals = data.get("totals") or {}
    checks = data.get("checks") or []
    sha = data.get("sha256") or []
    screenshots = data.get("screenshots") or []
    if len(sha) != 4:
        raise ValueError(f"expected 4 real-config sha256 entries, got {len(sha)}")
    if len(screenshots) != 9:
        raise ValueError(f"expected 9 screenshots, got {len(screenshots)}")

    group_order: list[str] = []
    for item in checks:
        group = str(item.get("group") or "")
        if group not in group_order:
            group_order.append(group)
    group_rows = []
    for group in group_order:
        rows = [item for item in checks if str(item.get("group") or "") == group]
        passed = sum(1 for item in rows if item.get("pass"))
        group_rows.append(
            "| "
            + GROUP_NAMES.get(group, group)
            + " | "
            + str(len(rows))
            + " | "
            + str(passed)
            + " | "
            + str(len(rows) - passed)
            + " |"
        )

    launch = data.get("launch") or {}
    isolated = data.get("isolated") or {}
    export_queue = (data.get("readings") or {}).get("exportQueue") or {}
    enqueue = export_queue.get("enqueue") or {}
    queued = enqueue.get("queued") or []
    if isinstance(queued, str):
        queued = [queued]
    queue_ids = [str(item) for item in queued]
    queue_id = (
        queue_ids[0] if queue_ids else str(enqueue.get("job_id") or enqueue.get("id") or "n/a")
    )

    sha_rows = [
        "| "
        + str(item.get("label") or "")
        + " | "
        + str(item.get("before") or "")
        + " | "
        + str(item.get("after") or "")
        + " | "
        + ("一致" if item.get("equal") else "不一致")
        + " |"
        for item in sha
    ]
    screenshot_lines = []
    screenshot_total = 0
    for entry in screenshots:
        actual = _screenshot_actual_bytes(entry)
        screenshot_total += actual
        screenshot_lines.append(
            "- "
            + str(entry.get("file") or "")
            + "（"
            + str(entry.get("width"))
            + "x"
            + str(entry.get("height"))
            + "，"
            + str(actual)
            + "B）"
        )

    lines = [
        "# M5 真窗 E2E 证据包",
        "",
        "- 数据源：desktop/tests/evidence/M5/e2e-metrics.json",
        "- generatedAt: " + generated_at,
        "- 耗时：" + str(round(duration_ms / 1000)) + "s",
        "- 判定：" + str(data.get("verdict") or "unknown").upper(),
        "- checks: "
        + str(totals.get("checks"))
        + " / failed: "
        + str(totals.get("failed"))
        + " / blocked: "
        + str(totals.get("blocked"))
        + " / consoleErrors: "
        + str(totals.get("consoleErrors")),
        "- 环境：Electron "
        + str(launch.get("electronVersion") or "n/a")
        + " / Node "
        + str(launch.get("node") or "n/a")
        + " / Python "
        + str(launch.get("python") or "n/a"),
        "- 隔离目录：" + str(isolated.get("dir") or "n/a"),
        "- 复现命令：cd desktop; node e2e/m5/run.mjs; python desktop/e2e/m5/gen_report.py",
        "",
        "## 断言汇总",
        "",
        "| 组 | 总数 | 通过 | 失败 |",
        "|---|---:|---:|---:|",
        *group_rows,
        "",
        "合计："
        + str(totals.get("checks"))
        + " 项，失败 "
        + str(totals.get("failed"))
        + "，console error "
        + str(totals.get("consoleErrors"))
        + "，BLOCKED "
        + str(totals.get("blocked"))
        + "，截图 "
        + str(len(screenshots))
        + " 张。",
        "",
        "## 关键读数（全部来自 e2e-metrics.json 与磁盘 os.stat）",
        "",
        "- enqueue job id：" + queue_id,
        "- enqueue queued：" + json.dumps(queue_ids, ensure_ascii=False),
        "- 四份配置 sha256 是否逐字一致："
        + ("是" if all(item.get("equal") for item in sha) else "否")
        + "（"
        + str(len(sha))
        + "/"
        + str(len(sha))
        + "）",
        "- 截图条数："
        + str(len(screenshots))
        + "；截图字节数合计（os.stat）："
        + str(screenshot_total),
        "",
        "## 四份配置 sha256",
        "",
        "| 配置 | before | after | 前后一致 |",
        "|---|---|---|---|",
        *sha_rows,
        "",
        "## 截图（字节数用 os.stat 现读）",
        "",
        *screenshot_lines,
        "",
        "## 一致性自检",
        "",
        "本文件由 gen_report.py 从 e2e-metrics.json 生成；--check 模式只校验不写，任何行漂移返回非 0。",
        "",
    ]
    return "\n".join(lines)


def check(data: dict, report_path: Path) -> int:
    expected = render(data)
    if not report_path.is_file():
        print(f"[gen_report] CHECK FAIL: report missing: {report_path}")
        return 1
    actual = report_path.read_text(encoding="utf-8")
    if expected == actual:
        print("[gen_report] CHECK PASS: report.md matches e2e-metrics.json and disk screenshots")
        return 0
    expected_lines = expected.splitlines()
    actual_lines = actual.splitlines()
    diffs = 0
    for index in range(max(len(expected_lines), len(actual_lines))):
        expected_line = expected_lines[index] if index < len(expected_lines) else None
        actual_line = actual_lines[index] if index < len(actual_lines) else None
        if expected_line != actual_line:
            diffs += 1
            print(f"[gen_report] LINE {index + 1} MISMATCH")
            print("  expected: " + (expected_line if expected_line is not None else "<missing>"))
            print("  actual:   " + (actual_line if actual_line is not None else "<missing>"))
    if diffs == 0:
        print("[gen_report] CHECK FAIL: trailing-newline mismatch")
        return 1
    print(f"[gen_report] CHECK FAIL: {diffs} line(s) differ")
    return 1


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Generate or check M5 report.md from e2e-metrics.json"
    )
    parser.add_argument("--check", action="store_true", help="validate without writing")
    parser.add_argument("--report", default=str(REPORT_PATH), help="report path for --check")
    args = parser.parse_args()
    try:
        data = json.loads(METRICS_PATH.read_text(encoding="utf-8"))
        report_path = Path(args.report)
        if args.check:
            return check(data, report_path)
        expected = render(data)
        report_path.write_text(expected, encoding="utf-8", newline="\n")
        print(f"[gen_report] WROTE {report_path}")
        print(
            f"[gen_report] generatedAt={data.get('generatedAt')} checks={data.get('totals', {}).get('checks')} screenshots={len(data.get('screenshots') or [])}"
        )
        return 0
    except Exception as exc:
        print(f"[gen_report] ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
