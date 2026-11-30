# M0 reviewer findings remediation (lead)

Reviewer verdict: APPROVED (no blocker/high). This file records the follow-up fixes made after the review.

## Fixed

| Finding | Change | Verification |
|---|---|---|
| F1 evidence: missing netstat-after / empty smoke logs | Added `netstat-after.txt` and `smoke-log-note.txt`; the original QA smoke stdout/stderr were empty because Start-Process redirects npm output while Electron writes `smoke.json`/`main.log`. | `Get-Item desktop/tests/evidence/M0/netstat-after.txt` → 46862 bytes; note explains redirect. |
| F2 RPC test weakness | Added `tests/wb/rpc_baseline.txt` with the exact 131-method baseline; `test_existing_rpc_table_is_not_reduced` now fails on any missing or unregistered method, not only `len >= 131`. | `pytest tests/wb/test_sidecar_pipe.py -q` → 7 passed in 2.38s. |
| F3 zero-port fake green | `listListeningTcpPorts` now returns `{ok,error,listeners}`; smoke records `netstatOk` and only passes `noTcpListeners` when netstat itself succeeds. | `npm run smoke` → exit 0; smoke.json has 10 checks including `netstatOk: true`, `noTcpListeners: true`, `tcpListeners: []`. |
| F4 event map mismatch | `WbEventMap` now uses real `app.toast` (level/message or level/text) and includes `job.created`; removed the fictional `toast` name. | `cd desktop && npm run typecheck` → exit 0; `npm run build` → exit 0. |
| F5 M1+ RPC overpromise | `WB_M0_IMPLEMENTED_RPC_METHODS = ["app.info","app.bootstrap","app.shutdown"]` added; the 14 future methods are explicitly marked as M1+ planned, not registered by M0. | Typecheck exit 0; M0 smoke calls only `app.info`. |
| F7 smoke assertion breadth | `appInfoOk` now requires exact name/version/config_path/media_root/disk byte fields; `appShellRendered` requires the product name, version, and backend text. | smoke.json checks all true after `npm run smoke`. |
| F8 interpreter portability | Added `desktop/README.md` documenting `WB_PYTHON_EXE` override and the M6 packaged-sidecar requirement. | File present; documented command path. |
| F9 check_colors regression | Added `tests/wb/test_check_colors.py` covering .tsx hit, .ts rgb hit, and `styles/tokens.css` exemption. | `pytest tests/wb/test_check_colors.py -q` → 1 passed in 0.08s; ruff check/format exit 0. |
| F10 pre-existing screenshots modified | Restored all 14 tracked `docs/screenshots/**/*.png` after the full pytest run; only `docs/screenshots/desktop-pro-m0/` remains in this change. | `git restore -- docs/screenshots`; `git status --porcelain` shows no old screenshot paths. |

## Deferred (documented M0 exception)

- F6 sidecar concurrency: M0 uses one read loop + a mutex writer because all M0 RPCs are metadata-level. Before long-running RPCs land in M1+, add the dispatch thread pool and serial write queue described in plan §3.1; this is a conscious M0 exception, not an unrecorded gap.

## Evidence refresh

- Post-fix smoke: `smoke-after-review-fixes.json` (6649 B) and `app-shell-after-review-fixes.png` (25963 B); both copied from `desktop/.smoke`.
- Original QA report remains as historical evidence of the state that was reviewed; this file records the delta.
