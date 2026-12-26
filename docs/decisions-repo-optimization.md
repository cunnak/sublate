# Repository Optimization Decisions & Three-Wave Plan

> Status: **Locked** (2026-12-27)
> Scope: Global repository architecture hygiene, CI/static guardrails, runtime hot-path optimization, and monolith modularization for Sublate (`video_workbench/` + `desktop/` + `scripts/` + `tests/wb/`).

## 1. Hard Invariants (Non-Negotiable)

All optimization waves must preserve the five architectural invariants documented in [architecture.md](architecture.md):

1. **Zero TCP Ports & Strict CSP**: Desktop runtime communicates strictly over Windows Named Pipes (`--sidecar-pipe`) and read-only `wb-media://`; renderer CSP `connect-src 'none'` and stdio-only MCP server remain untouched.
2. **Single Color Source of Truth**: Only `desktop/src/styles/tokens.css` may define raw colors (`scripts/check_colors.py`).
3. **Single Config Owner**: Runtime state writes exclusively to `~/.video-workbench/workbench.json`; `~/.bili-scribe/` is never created or written.
4. **License & Font Compliance**: Strict MIT / LGPL boundary (`scripts/gpl_scan.py`), `THIRD_PARTY_NOTICES.md`, and verbatim MiSans attribution in About view.
5. **Byte-Locked & Submodule Boundaries**:
   - Never modify `third_party/bili-scribe`.
   - Never modify byte-locked vendored files (`video_workbench/core/summary/roles.py`, `video_workbench/core/summary/summarizer.py`, `video_workbench/infra/notecache.py`) or SHA-locked prompt templates (`video_workbench/resources/prompts/*.txt`).
   - Preserve the 180-method RPC contract (`tests/wb/rpc_baseline.txt`) and PyInstaller static import discoverability (`video_workbench_sidecar.spec`, `video_workbench.spec`).
   - Legacy pywebview frontend (`video_workbench/web/`) is **frozen in maintenance-only mode**: keep existing tests green without investing refactoring effort in `web/`.

## 2. Settled Decisions

| ID | Decision | Rationale |
|---|---|---|
| **D1** | **Three-Wave Staged Execution** (`Wave 1 -> Wave 2 -> Wave 3`) | Prevents cross-cutting regressions. Wave 1 installs guardrails and closes CI blind spots first; Wave 2 fixes hot-path performance, IPC resilience, and silent error swallowing; Wave 3 decomposes monolith files behind stable public facades. |
| **D2** | **Retire M2 Transitional Showcase (`Showcase.tsx` & `M2AcceptancePanel.tsx`)** | `#/showcase` was a temporary M1/M2 shell verification harness and accounts for 100% (91/91) of remaining bare-CJK exemptions in `scripts/bare_cjk_baseline.txt`. Retiring it shrinks production bundle surface and achieves true **0 bare-CJK** across `desktop/src`. Shared CSS primitives still consumed by production views (`.m2-progress*`, `.styles__card*`, `.about__notice`) must be migrated into production stylesheets before removing `m2.css` and `showcase.css`, and `smoke-runner.ts` `captureAppShell` must probe `#/about` (`app.info`) instead of `#/showcase`. |
| **D3** | **Freeze `video_workbench/web/`** | Electron (`desktop/`) is the sole release shell. `video_workbench/web/` remains intact to satisfy dual-track fallback tests without spending refactoring budget. |
| **D4** | **File-Size Ratchet Gate (`scripts/check_file_sizes.py`)** | With 63 tracked source files exceeding 1,000 lines, one-off splitting without a mechanical ratchet will regress. Wave 1 introduces a deterministic line-count ratchet in CI: new code files have a hard ceiling (e.g., 600 lines), and legacy oversized files are ratcheted downward as Wave 3 splits them. |
| **D5** | **Close CI Test & Lint Blind Spots** | Wire existing fast frontend test suites (`desktop`: `npm test`, `npm run test:m2`, and `src/tests/asr-phase4b.mjs`) into `.github/workflows/ci.yml`; modernize `ruff.toml` and root `package.json`; register explicit `pytest` markers (`slow`, `playwright`, `ffmpeg`) in `pytest.ini` for fast local iteration while keeping full regression in CI. |
| **D6** | **Static Imports & Re-Export Compatibility on Monolith Splits** | `tests/wb/` contains white-box `monkeypatch` targets against `video_workbench.app.service` and `video_workbench.core.task_modes`, and PyInstaller freezes require static import graphs. Wave 3 splits must use explicit static imports (never `importlib` string indirection) and preserve module-level patch targets on the facade modules. |

## 3. Wave Breakdown & Acceptance Gates

### Wave 1 — Guardrails, CI Blind-Spot Closure, M2 Showcase Retirement & Repo Hygiene
- **W1-A (Docs, Ratchet & Python Tooling)**:
  - Author concise root `AGENTS.md` (~100 lines: architecture map, hard invariants, fast/full test commands, file-size ratchet rule).
  - Add `scripts/check_file_sizes.py` + `scripts/file_size_baseline.txt` + unit test `tests/wb/test_file_size_ratchet.py`.
  - Clean `ruff.toml` stale `bili-scribe` header/excludes (preserving byte-lock safety), register `slow` / `playwright` / `ffmpeg` markers in `pytest.ini`, and fix root `package.json` metadata/scripts.
- **W1-B (M2 Showcase Retirement & Zero Bare-CJK)**:
  - Migrate `.m2-progress*`, `.styles__card*`, and `.about__notice` to production CSS; remove `desktop/src/Showcase.tsx`, `desktop/src/components/M2AcceptancePanel.tsx`, `desktop/src/styles/m2.css`, and `desktop/src/styles/showcase.css`.
  - Update `App.tsx`, `CleanFeed.tsx`, `main.tsx`, `ipc-contract.ts` comment, `smoke-runner.ts` (`captureAppShell` -> `#/about`), `desktop/src/tests/asr-phase4b.mjs` (clear `FROZEN_ALLOW` + sync 5-step onboarding assertion `G04`), and empty `scripts/bare_cjk_baseline.txt` to 0 entries (keeping file path intact for `build-windows.yml` preflight).
- **W1-C (CI Gate Upgrade)**:
  - Update `.github/workflows/ci.yml` (and `.github/workflows/build-windows.yml` bare-CJK comment/strict check) to run `desktop` `npm test`, `npm run test:m2`, `node src/tests/asr-phase4b.mjs`, `python scripts/scan_bare_cjk.py --root desktop --strict`, and `python scripts/check_file_sizes.py`.

### Wave 2 — Runtime Hot-Paths, Electron IPC Resilience & Backend Deduplication
- **W2-A (Backend Hot-Paths & Query/Memory Efficiency)**:
  - `video_workbench/core/waveform.py`: replace full-buffer `proc.communicate()` PCM read with true chunked streaming reads (`stdout.read(chunk_size)`), bounding peak memory to O(chunk + buckets).
  - `video_workbench/infra/db.py` & `video_workbench/infra/repo.py`: add missing composite indexes on `wb_subtitle`, `wb_summary`, `wb_publish_note` (non-destructive `CREATE INDEX IF NOT EXISTS`) and eliminate heavy `SELECT *` payload deserialization in list/metadata queries where full `segments_json` is unused.
  - `video_workbench/app/jobs.py`: replace `0.2s` busy-sleep semaphore acquisition polling with `threading.Condition` wakeup.
- **W2-B (Backend Deduplication & Silent-Exception Hardening)**:
  - Consolidate duplicated `_hide_console_children` / `_bind_stdio` across `desktop.py` and `sidecar_entry.py` into a shared helper in `video_workbench/infra/`.
  - Consolidate duplicated prompt-loading helpers (respecting `core/prompt_source.py` and byte-locked files).
  - Audit and replace high-risk silent `except Exception: pass` blocks in `app/` and `core/` with structured `logger.debug` / `logger.warning` diagnostics (preserving intentional best-effort cleanup semantics).
- **W2-C (Electron IPC Resilience & Frontend Rendering Hot-Paths)**:
  - `desktop/electron/sidecar-client.ts` & `main.ts`: add bounded exponential backoff on dead-pipe reconnects, reject/clear pending `waiters` on `stop()`, enforce `ping` timeout, and emit diagnostic state when sidecar exits unexpectedly.
  - `desktop/src/panels/TimelinePanel.tsx`: decouple high-frequency `playhead` cursor drawing from the static waveform/segment base canvas (dual-canvas overlay or cached offscreen bitmap) to avoid full waveform redraws on every `timeupdate`.
  - `desktop/src/pages/SubtitlePage.tsx` & `desktop/src/panels/SubtitleTablePanel.tsx`: add windowed rendering + `React.memo` row optimization so multi-thousand-row transcripts remain 60fps while preserving keyboard navigation, search/QC filtering, `data-testid` attributes, and scroll-into-view behavior.

### Wave 3 — Monolith Modularization (Zero External Contract Drift)
- **W3-A (`video_workbench/app/service.py` 15,899L Decomposition)**:
  - Extract request parameter dataclasses/validators into `video_workbench/app/schemas.py` (or domain schema modules) and domain RPC handler mixins into `video_workbench/app/handlers/` (`library`, `capture_download`, `subtitle_asr`, `summary_publish`, `clip_nle`, `merge_modes`, `system_settings`).
  - Keep `WorkbenchService` and all monkeypatched module-level symbols re-exported on `video_workbench/app/service.py` so all 180 RPC routes and 209+ `tests/wb/` suites pass with zero drift.
- **W3-B (`video_workbench/core/task_modes.py` 5,475L Decomposition)**:
  - Split catalog/schema definitions, DAG validation & presets, progress tracker, and `PipelineCoordinator` into focused submodules under `video_workbench/core/modes/` (or `task_modes_*.py`), preserving `video_workbench.core.task_modes` public & monkeypatched exports.
- **W3-C (Frontend Monolith Pages & Stylesheet Decomposition)**:
  - Split `desktop/src/pages/ClipPage.tsx` (2,176L) and `desktop/src/pages/SubtitlePage.tsx` (1,852L) into cohesive domain hooks and subcomponents under `desktop/src/pages/clip/` and `desktop/src/pages/subtitle/`.
  - Split `desktop/src/styles/business-pages.css` (5,007L) into stage-scoped stylesheets (`capture-library.css`, `subtitle-summary.css`, `clip-merge.css`, etc.) and deduplicate repeated selectors (`.wb-inspector`, `.wb-vb`, `.wb-library`), preserving cascade order and `check_colors.py` compliance.
  - Tighten `scripts/file_size_baseline.txt` downward to lock in the Wave 3 reductions permanently.

## 4. Mandatory Verification Suite (Every Wave)

1. `ruff check --force-exclude --extend-exclude video_workbench/core/summary/roles.py --extend-exclude video_workbench/core/summary/summarizer.py --extend-exclude video_workbench/infra/notecache.py video_workbench scripts tests/wb` -> 0 errors.
2. `python scripts/scan_privacy.py --strict` -> `PRIVACY_VIOLATIONS=0 PASS`.
3. `python scripts/scan_bare_cjk.py --root desktop --strict` & `--electron` -> 0 bare CJK.
4. `python scripts/scan_preburial.py --root desktop` -> `PREBURIAL_VERDICT PASS`.
5. `python scripts/check_colors.py --root desktop/src` & `--root desktop/electron` -> 0 hardcoded colors.
6. `python scripts/check_file_sizes.py` -> PASS.
7. `cd desktop && npm run typecheck && npm test && npm run test:m2 && node src/tests/asr-phase4b.mjs && npm run smoke` -> all green, 0 TCP listeners, real sidecar RPC roundtrip verified.
8. Exclusive full backend regression (`PATH="/c/Program Files/Git/cmd:$PATH" .venv/Scripts/python.exe -m pytest tests/wb -q -p no:randomly`) + `git status --porcelain` clean check -> 0 failures.
9. Independent heterogeneous blind review (Helium + DSH clean read-only sessions) -> all Must-Fix items resolved before local `git commit`.
