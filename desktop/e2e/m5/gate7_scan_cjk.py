# -*- coding: utf-8 -*-
import re
import sys
from pathlib import Path

root = Path(sys.argv[1])
new_tsx = [
    "desktop/src/components/RecoveryModal.tsx",
    "desktop/src/components/StatusBar.tsx",
    "desktop/src/history/store.tsx",
]
touched_tsx = [
    "desktop/src/panels/ExportQueuePanel.tsx",
    "desktop/src/panels/HistoryPanel.tsx",
    "desktop/src/panels/SubtitleTablePanel.tsx",
    "desktop/src/panels/TimelinePanel.tsx",
    "desktop/src/workspace/WorkbenchShell.tsx",
]


def strip_comments(text):
    # remove block comments and line comments, preserving newlines/positions
    text = re.sub(r"/\*.*?\*/", lambda m: "\n" * m.group(0).count("\n"), text, flags=re.S)
    text = re.sub(r"//[^\n]*", "", text)
    return text


def scan(files):
    total = 0
    for rel in files:
        p = root / rel
        text = p.read_text(encoding="utf-8")
        code = strip_comments(text)
        hits = []
        for i, line in enumerate(code.splitlines(), 1):
            if re.search(r"[\u4e00-\u9fff]", line):
                hits.append((i, line.strip()))
        print(f"{rel}: CJK_LINES={len(hits)}")
        for i, line in hits:
            print(f"  {i}: {line[:220]}")
        total += len(hits)
    return total


print("== NEW TSX ==")
n = scan(new_tsx)
print("NEW_TSX_CJK_LINES=", n)
print("== M5 TOUCHED TSX ==")
t = scan(touched_tsx)
print("TOUCHED_TSX_CJK_LINES=", t)
sys.exit(1 if n > 0 or t > 0 else 0)
