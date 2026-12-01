# -*- coding: utf-8 -*-
import re
import sys
from pathlib import Path

root = Path(sys.argv[1])
exts = {".ts", ".tsx", ".js", ".jsx", ".css"}
# M5 新增/触及的 TSX 面；raw error 展示只在这个面上判违规。
M5_TSX = [
    "components/RecoveryModal.tsx",
    "components/StatusBar.tsx",
    "history/store.tsx",
    "panels/ExportQueuePanel.tsx",
    "panels/HistoryPanel.tsx",
    "panels/SubtitleTablePanel.tsx",
    "panels/TimelinePanel.tsx",
    "workspace/WorkbenchShell.tsx",
]


def strip_comments(text):
    text = re.sub(r"/\*.*?\*/", lambda m: "\n" * m.group(0).count("\n"), text, flags=re.S)
    text = re.sub(r"//[^\n]*", "", text)
    return text


def files():
    return [p for p in root.rglob("*") if p.is_file() and p.suffix in exts]


def hits_for(pattern):
    rx = re.compile(pattern)
    out = []
    for p in files():
        rel = p.relative_to(root).as_posix()
        code = strip_comments(p.read_text(encoding="utf-8", errors="replace"))
        for i, line in enumerate(code.splitlines(), 1):
            if rx.search(line):
                out.append((rel, i, line.strip()))
    return out


def m5_hits_for(pattern):
    rx = re.compile(pattern)
    out = []
    for rel in M5_TSX:
        p = root / rel
        if not p.is_file():
            continue
        code = strip_comments(p.read_text(encoding="utf-8", errors="replace"))
        for i, line in enumerate(code.splitlines(), 1):
            if rx.search(line):
                out.append((rel, i, line.strip()))
    return out


process_hits = hits_for(r"process\.platform")
bili_hits = hits_for(r"bili[-_]scribe")
# 正常引用计数：resolveUnknownError 是薄 wrapper，内部调用 resolveRpcError；
# 两者用于观察错误统一出口的使用面，不作为违规判定。
rpc_error_hits = hits_for(r"resolveRpcError")
unknown_error_hits = hits_for(r"resolveUnknownError")
raw_error_message_hits = m5_hits_for(r"\{[^}\n]*\berrorMessage\b[^}\n]*\}")
raw_error_dot_message_hits = m5_hits_for(r"\berror\.message\b")

print("FILES_SCANNED=", len(files()))
print("PROCESS_PLATFORM_CODE_HITS=", len(process_hits))
for h in process_hits:
    print("PP", h)
print("BILI_SCRIBE_CODE_HITS=", len(bili_hits))
for h in bili_hits:
    print("BS", h)
print("RESOLVE_RPC_ERROR_HITS=", len(rpc_error_hits))
for h in rpc_error_hits:
    print("RPC", h)
print("RESOLVE_UNKNOWN_ERROR_HITS=", len(unknown_error_hits))
for h in unknown_error_hits:
    print("UNKNOWN", h)
print("RAW_ERROR_MESSAGE_HITS=", len(raw_error_message_hits))
for h in raw_error_message_hits:
    print("RAW_EM", h)
print("RAW_ERROR_DOT_MESSAGE_HITS=", len(raw_error_dot_message_hits))
for h in raw_error_dot_message_hits:
    print("RAW_EDM", h)

violations = [
    len(process_hits),
    len(bili_hits),
    len(raw_error_message_hits),
    len(raw_error_dot_message_hits),
]
sys.exit(1 if any(count > 0 for count in violations) else 0)
