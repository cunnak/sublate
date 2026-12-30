# AGENTS.md — Sublate (VideoWorkbench)

Contributor and AI-agent routing guide for **Sublate** (`video_workbench/` + `desktop/`).
Read [docs/architecture.md](docs/architecture.md), [docs/development.md](docs/development.md), and [docs/decisions-repo-optimization.md](docs/decisions-repo-optimization.md) before changing architecture, RPC contracts, or build scripts.

## 1. Dual-Process Architecture

- **Electron shell (`desktop/`)** — sole release frontend:
  - Main process (`desktop/electron/main.ts`): window lifecycle, Dockview layout, read-only `wb-media://` protocol, `preload.ts` IPC allowlist, and spawns the sidecar child process.
  - Renderer (`desktop/src/`): React 19 + TypeScript + Dockview (six stages: Capture / Library / Subtitles / Summary / Clips / Merge). CSP is `connect-src 'none'`.
- **Python sidecar (`video_workbench/sidecar_entry.py`)** — packaged as `VideoWorkbenchSidecar.exe`:
  - Communicates strictly over Windows Named Pipes (`--sidecar-pipe`), newline-delimited JSON-RPC 2.0.
  - Entrypoints sharing `video_workbench/app/service.py`: `sidecar_entry.py`, `desktop.py` (legacy pywebview dev shell), `mcp_server.py` (stdio MCP, 12 tools), and `cli.py`.
- **Backend layout**:
  - `video_workbench/app/`: `service.py` (RPC dispatcher), `rpc.py`, `jobs.py`, `events.py`, `errors.py`.
  - `video_workbench/core/`: media pipeline (download, ASR, subtitles, summary, clip, merge, NLE export, copywriter, cover).
  - `video_workbench/infra/`: `db.py`, `repo.py`, `ffmpeg.py`, `llm.py`, `models.py`, `log.py`, `files.py`, `cookies.py`.
  - `video_workbench/workers/`: subprocess workers (`asr_worker`, `download_worker`, `batch_worker`).
  - `scripts/`: build, packaging, and static gates.
  - `tests/wb/`: pytest backend/UI suites + `frontend_test.js` jsdom tests.

## 2. Five Non-Negotiable Invariants

1. **Zero TCP ports & strict CSP.** No TCP/HTTP/WS listeners in desktop or MCP runtimes. Use Windows Named Pipes (`--sidecar-pipe`), allowlisted read-only `wb-media://`, and stdio MCP only. Never relax renderer `connect-src 'none'`.
2. **Single color source.** Only `desktop/src/styles/tokens.css` may define raw color literals (`scripts/check_colors.py`). Icons and Canvas code must read semantic CSS variables via `getComputedStyle`.
3. **Single config owner.** Runtime writes go exclusively to `~/.video-workbench/workbench.json` (with `wb.db` and `key.bin` alongside it). Never create or write `~/.bili-scribe/` or generate `config.yaml`/`.bak`.
4. **License & font compliance.** Strict MIT/LGPL boundary (`scripts/gpl_scan.py`). Preserve `THIRD_PARTY_NOTICES.md` and verbatim MiSans attribution in the About view; do not subset or repackage MiSans.
5. **Frozen tracks, byte-locked files & RPC contract.**
   - `video_workbench/web/` is frozen in maintenance-only mode (dual-track fallback with `desktop.py`). Keep tests green; do not refactor it.
   - `third_party/bili-scribe` must never be modified.
   - Byte-locked vendored files (do not edit or add `# noqa`): `video_workbench/core/summary/roles.py`, `video_workbench/core/summary/summarizer.py`, `video_workbench/infra/notecache.py`.
   - SHA-locked prompt templates (do not edit; `-text` in `.gitattributes`): `video_workbench/resources/prompts/*.txt`.
   - Preserve the registered RPC contract in `tests/wb/rpc_baseline.txt` (183 methods; add new routes there in the same change) and static imports needed by PyInstaller (`video_workbench_sidecar.spec`, `video_workbench.spec`).

## 3. Verification Commands

Use `.venv/Scripts/python.exe` and `.venv/Scripts/ruff.exe` on Windows (avoid bare `python` alias). Set `PYTHONIOENCODING=utf-8` when output contains CJK. In Windows PowerShell 5.1, chain commands with `;` rather than `&&`.

### Fast Local Checks
```bash
# Python lint (do NOT drop --force-exclude or the 3 byte-locked --extend-exclude flags)
.venv/Scripts/ruff.exe check --force-exclude \
  --extend-exclude video_workbench/core/summary/roles.py \
  --extend-exclude video_workbench/core/summary/summarizer.py \
  --extend-exclude video_workbench/infra/notecache.py \
  video_workbench scripts tests/wb

# Fast pytest subset (skip slow, Playwright, and FFmpeg integration tests)
.venv/Scripts/python.exe -m pytest tests/wb -m "not slow and not playwright and not ffmpeg" -q -p no:randomly

# Static guardrails
.venv/Scripts/python.exe scripts/scan_privacy.py --strict
.venv/Scripts/python.exe scripts/scan_bare_cjk.py --root desktop --strict
.venv/Scripts/python.exe scripts/scan_bare_cjk.py --root desktop --electron
.venv/Scripts/python.exe scripts/scan_preburial.py --root desktop
.venv/Scripts/python.exe scripts/check_colors.py --root desktop/src
.venv/Scripts/python.exe scripts/check_colors.py --root desktop/electron
.venv/Scripts/python.exe scripts/check_file_sizes.py

# Frontend & desktop checks
node tests/wb/frontend_test.js
cd desktop && npm run typecheck && npm test && npm run test:m2 && npm run test:contracts && npm run smoke
```

### Full Backend Regression (Exclusive)
- Full `pytest` is **single-process exclusive**: run only one full `pytest` process at a time on a machine to avoid long-task deadlocks.
- Prepend Git for Windows `cmd` to `PATH` so `git config --system --get core.autocrlf` is visible to `test_git_no_normalization_on_locked_paths.py`:
```bash
export PATH="/c/Program Files/Git/cmd:$PATH"
.venv/Scripts/python.exe -m pytest tests/wb -q -p no:randomly
```

## 4. File-Size Ratchet & Anti-Bloat Rules

- `scripts/check_file_sizes.py` enforces a deterministic line-count ratchet on tracked `.py`, `.ts`, `.tsx`, `.js`, `.mjs`, `.cjs`, and `.css` files (excluding `third_party/`, `video_workbench/web/vendor/`, `desktop/sidecar/`, `docs/assets/`, and the 3 byte-locked `.py` files).
- **New/unlisted files ceiling:** `MAX_NEW_FILE_LINES = 600`.
- **Legacy oversized files:** exact current limits are frozen in `scripts/file_size_baseline.txt`. Shrinking or deleting a baseline file passes automatically; run `python scripts/check_file_sizes.py --tighten` to lower or prune entries afterward.
- **Do not raise limits or expand the baseline** to bypass a failure — split oversized modules behind stable facades and preserve monkeypatch targets with explicit static imports.
- Search for existing helpers before creating new ones.
- Never run `ruff format .` across the repo (byte-locked files prevent repo-wide formatting). Format only explicit edited files.
- Never write UI test screenshots into the repository; write them to `tmp_path`.

## 5. Privacy & Safety Gate

`scripts/scan_privacy.py --strict` scans all tracked text files. Never commit personal usernames, absolute home paths (use placeholder names if examples are required), internal folder names, local proxy ports, or real credentials/cookies.
