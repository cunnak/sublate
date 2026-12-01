# -*- coding: utf-8 -*-
import re
import sys
from pathlib import Path

root = Path(sys.argv[1])
exts = {".ts", ".tsx", ".js", ".jsx", ".css"}
needles = [r'.split("\\")', r".split('\\')", r'+ "\\"', r"+ '\\'"]


def strip_comments(text):
    text = re.sub(r"/\*.*?\*/", lambda m: "\n" * m.group(0).count("\n"), text, flags=re.S)
    text = re.sub(r"//[^\n]*", "", text)
    return text


all_hits = []
drive_hits = []
for p in sorted(root.rglob("*")):
    if not p.is_file() or p.suffix not in exts:
        continue
    rel = p.relative_to(root).as_posix()
    text = p.read_text(encoding="utf-8", errors="replace")
    code = strip_comments(text)
    for n in needles:
        for i, line in enumerate(code.splitlines(), 1):
            if n in line:
                all_hits.append((rel, i, n, line.strip()))
    # drive-letter regex literal: /... [A-Za-z] : ... / or /^[A-Za-z]:...
    for i, line in enumerate(code.splitlines(), 1):
        # find regex literal chunks beginning with / and containing a drive class + colon
        for m in re.finditer(r"/(?:[^/\\\n]|\\.)*\[[^\]]*A-Za-z[^\]]*\][^/\n]*/", line):
            if ":" in m.group(0):
                drive_hits.append((rel, i, m.group(0), line.strip()))
print("FILES_SCANNED=", sum(1 for p in root.rglob("*") if p.is_file() and p.suffix in exts))
print("SPLIT_OR_CONCAT_HITS=", len(all_hits))
for x in all_hits:
    print("HIT", x)
print("DRIVE_REGEX_HITS=", len(drive_hits))
for x in drive_hits:
    print("DRIVE", x)
sys.exit(1 if all_hits or drive_hits else 0)
