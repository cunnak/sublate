# Sublate Defect Remediation Decisions & 5-Batch Plan

> Status: **Locked** (2026-12-27)
> Scope: Targeted remediation of 10 user-reported defects across `desktop/` and `video_workbench/`.
> Execution Mode: Native AGY Swarm per batch (local verification + static/unit/E2E gates), followed by clean read-only DSH blind review and user confirmation before each local `git commit`.

## 1. Hard Invariants (Inherited)

All batches must strictly preserve the five invariants in [AGENTS.md](../AGENTS.md) and [decisions-repo-optimization.md](decisions-repo-optimization.md):
1. Zero TCP ports in desktop/MCP runtimes; renderer CSP stays `connect-src 'none'`.
2. Single color source (`desktop/src/styles/tokens.css` only; `scripts/check_colors.py` 0 violations).
3. Single runtime config owner (`~/.video-workbench/workbench.json`; never create or write `~/.bili-scribe/`).
4. Zero bare CJK in `desktop/src` and `desktop/electron` (`scripts/scan_bare_cjk.py --strict` and `--electron`).
5. File-size ratchet (`scripts/check_file_sizes.py`), privacy gate (`scripts/scan_privacy.py --strict`), byte-locked files, and `tests/wb/rpc_baseline.txt` contract kept in sync.

## 2. Settled Tradeoff Decisions

| ID | Defect | Decision | Rationale |
|---|---|---|---|
| **Q1** | #2 Task Center active tab | Keep 4 primary tabs + More in 340px single-line header: `All / Active / Download / Clip / More` (move `Export` into `More`). | `Clip` is high-frequency while `Export` is low-frequency; preserves single-line no-wrap drawer invariant. |
| **Q2** | #6 Retry/resume `out_dir` trust | Auto-trust persisted `payload.out_dir` on `resume_pipeline`, `restore_waiting_reviews`, and `job_retry`; also persist up to 32 OS-dialog-picked directories in `~/.video-workbench/workbench.json`. | Eliminates post-restart false validation failures while preserving the security boundary (only OS-dialog-picked or previously authorized absolute existing dirs are trusted; never raw arbitrary renderer strings). |
| **Q3** | #9 Sub-job rerun button | Enable rerun on finished (`succeeded`/`failed`/`canceled`) jobs and pipeline steps; carry original `job_id` on inherited steps; add backend single-step force-rerun RPC for executable `skipped` steps (excluding manual gates `clip.review`/`merge.run`, without auto-running downstream). | Gives users full single-step control over both completed and skipped steps without risking unintended full-pipeline reruns. |
| **Q4** | #10 Full-video chapter coverage | Fix chapter clustering/rebalancing algorithm in `clip_longform.py` (and diagnose empty map chunk failures) so new AI analyses evenly cover the full duration within <=10 chapters; do not mutate existing project trees from read-only chapter text endpoints. | Keeps chapter text views strictly read-only and avoids silently overwriting manually curated candidate trees. |
| **Q5** | Delivery & review cadence | 5 sequential batches (`B1 -> B2a -> B2b -> B3 -> B4`). Each batch: Swarm execution -> local full batch gates -> independent clean read-only DSH blind review -> fix any Must-Fix -> user confirmation -> local `git commit`. | Enforces isolated blast radius, end-to-end proof, and cross-family blind verification per batch. |

## 3. Five-Batch Scope & Acceptance Criteria

### B1 — Update Checker Fallback (#1) & Custom Output Dir Persistence (#6)
- **#1 (`desktop/electron/`)**:
  - Extract GitHub release probing into a new module (e.g. `desktop/electron/updater-release.ts`) so `desktop/electron/updater.ts` stays at or below its 1343-line baseline.
  - Probe `api.github.com/repos/cunnak/sublate/releases/latest` first; on HTTP `403` / `429`, automatically fall back to GitHub web (`https://github.com/cunnak/sublate/releases/latest` with `Accept: application/json` / 302 tag resolution + `https://github.com/cunnak/sublate/releases/expanded_assets/<tag>` HTML asset link parsing).
  - Enforce HTTPS + official GitHub host allowlist and mandatory `SHA256SUMS.txt` verification on fallback downloads; refine rate-limit error copy via `desktop/electron/i18n.ts`.
  - Add unit tests covering API 403/429 -> web fallback success, invalid host rejection, and dual-path failure.
- **#6 (`video_workbench/`)**:
  - Persist OS-dialog-picked external directories (capped at 32 normalized entries) in `~/.video-workbench/workbench.json` via the canonical config owner and reload them into `service._picked_dirs` on startup (ignoring non-existent/invalid entries safely).
  - Re-register trusted persisted `payload.out_dir` on `resume_pipeline`, `restore_waiting_reviews`, and `job_retry` (still enforcing absolute, non-device, existing directory checks).
  - Add backend regression tests proving cross-restart `resume_pipeline`, `restore_waiting_reviews`, and new task submission to a previously picked external directory succeed while unpicked arbitrary paths remain rejected with `VALIDATION`.

### B2a — Task Center Active Tab (#2), Delete/Clear (#7) & Sub-Job Rerun (#9)
- **#2**: Add `active` ("进行中") tab right after `all`, filtering `running`/`queued` (including `waiting_merge`/`waiting_review`) with the same pipeline-folding and single-batch-hiding deduplication as `all`; move `export` into `More`.
- **#7**: Add `job.delete` (single terminal job; deletes associated child rows when deleting `pipeline.run`; rejects active jobs; never deletes media files) and `job.clear` (bulk clear terminal jobs, optionally by status scope); sync `tests/wb/rpc_baseline.txt`, `desktop/shared/ipc-contract.ts`, `JobsPanel.tsx`, and context menu.
- **#9**: Add rerun action for `succeeded` jobs (both standalone rows and pipeline steps); preserve `job_id` during `inherit()`; add `task_mode.step.rerun` RPC for executable `skipped`/unbacked steps (rejecting manual gates `clip.review`/`merge.run` and active pipelines, never auto-running downstream).

### B2b — Status Bar & Step Localization (#3) & Batch Export Progress (#8)
- **#3**: `StatusBar.tsx` retains `type` & `target_title` and falls back to `t(jobKindKey(lead.type))` instead of raw `clip.export`; localize `statusbar.progress.eta*` in `zh-CN.ts`; localize bare English step notes such as `no_word_timestamps`.
- **#8**: Aggregate batch step progress in `_run_batch_isolated` / `PipelineRunTracker` as `(completed + current_progress) / total` with `第 k/N 条` stage text and register all batch child IDs; guard frontend `applyChildToParent` from clobbering aggregated batch progress; deduplicate `StatusBar` active jobs via folded-child filtering and batch-stable progress calculation, preferring `running` jobs as the lead label.

### B3 — Task Mode Whole-Video Chapter Export (#4) & Balanced <=10 Chapter Coverage (#10)
- **#4**: Add `whole_chapters` ("整片带章") option to `clip.export` `output_mode`; in `coord_export.py`, call `service.clip_export_merged(..., candidate_ids=None, write_chapters=True)` directly without mixing in highlights; sync frontend mode config & i18n.
- **#10**: Diagnose why later chunks returned empty chapters on long recordings; fix `_group_sections` orphan assignment so contiguous omitted sections split into bounded candidate chapters instead of piling into the last chapter; add post-reduce balance safeguard so <=10 top-level chapters evenly span the full duration.

### B4 — Publish Gate Visual Prominence & Guidance (#5)
- Deduplicate repeated `confirmed` blocker wording in top toolbar note; elevate the confirmation checkbox into a high-contrast action callout using `tokens.css` semantic tokens; place collapsed passed-gates below actionable items; make top blocker note clickable to scroll/highlight the pending control.
- Verify with `ui-ux-governance`, `de-slop`, and live Playwright/desktop visual check.
