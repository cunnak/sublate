# Changelog

All notable changes to **Sublate** *(formerly VideoWorkbench)* are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.0] - 2026-12-15

Major upgrade introducing **Longform Auto-Clip v2** and the **DaVinci-style Hybrid Workbench** with sitewide UI/UX declutter.

### Added

- **Longform Auto-Clip & 3-Level Chapter Tree**:
  - High-concurrency MAP→REDUCE chaptering (`clip.concurrency`, default `6`, adaptive 429 backoff) producing adaptive 3-level trees (`Chapter → Section → Highlight`) with computed parent envelopes and configurable chapter granularity (`15–30 min`, `30–60 min`, `topic-only`).
  - Independent parent/child `ranges`, multi-range compaction/restore (`clip.compact` / `clip.compact.restore`), topic compilation (`clip.topic.compile`), adjacent section merging (`clip.chapter.merge`), safe chapter deletion choices, and audio-crossfade multi-range export + NLE flattening.
  - Real fractional job progress reporting (`ctx.progress`) across all clip phases and clean cooperative cancellation with zero partial tree corruption.
- **DaVinci Hybrid Workbench & 40px Panel Rail**:
  - Subtitle and Clip pages adopt a single-screen anchored layout (upper preview + editor list, fixed `196px` bottom waveform timeline, collapsible right Inspector with auto-collapse at `1100×720`).
  - Right auxiliary panels (Jobs / History / Export Queue) collapse into a `40px` icon rail with live progress/error badges and non-disruptive overlay drawers (`Escape` to close).
  - Settings Speech Model section now collapses into a compact secondary disclosure menu showing the active default model and download status.
- **Design System Boundary Checklist**: Appended §4.1 (10-item interactive boundary checklist) to `DESIGN.md`.

### Changed

- **Sitewide UI/UX Declutter**:
  - Moved layout switching into the top-bar Layout Menu and removed in-page workspace view segmented controls and unused `ParamsPanel`.
  - Converged solid primary CTAs to at most one per screen, unified filter/checkbox visual grammar, narrowed Settings rail to `156px`, fixed sticky subtitle style preview + dark-mode color swatch inner rings, and replaced color-only publish gate dots with semantic status icons.
  - Folded low-frequency actions into popovers/menus, hid zero-count stage chips and empty pagination controls, and replaced raw ISO timestamps with localized readable times.

### Fixed

- Resolved P0 desktop defects across subtitle table zero-overflow editing, clip preview/timeline clipping, stale toast leakage across project switches, misplaced CUDA installer copy in ASR Settings, and `1100px` status bar right-edge clipping.
- Sanitized repository privacy checks (`PRIVACY_VIOLATIONS=0`).

## [1.0.0] - 2026-12-08

First public release of **Sublate** for Windows x64.

### Added

- **Brand & Desktop Shell**: Rebranded from VideoWorkbench to **Sublate** (*Aufhebung*) with a constructivist triad mark, launch slate animation, three built-in skins (`Studio`, `Ark`, `Exhibition`) plus `System` auto-follow, and 8 curated accent presets with custom color picker.
- **Adaptive Windows Icons**: Live theme and accent color sync across the window titlebar, taskbar button, Desktop/Start Menu shortcuts, and AppsFolder via Win32 `SHChangeNotify`.
- **Full Local-First Video Pipeline**:
  - **Ingest**: Bilibili (`BV`/`av`/`ep`/`ss`/collections), YouTube single videos & playlists (with chapter parsing and human-subtitle reuse), and local media files.
  - **Local ASR & Subtitles**: Offline `faster-whisper` (CUDA with automatic CPU fallback), subtitle editor, QA checks, AI-assisted optimization, bilingual translation with glossary, and style presets.
  - **AI Summary & Obsidian Export**: BYOK OpenAI-compatible gateways and zero-key local Ollama / LM Studio; exports `<title>.md` + `assets/` (or ZIP) with 1280px sampled keyframes, 10-key frontmatter, platform timecode backlinks, and Collection MOC.
  - **Clips & 5-Channel NLE Delivery**: Source timeline rough cut (`2s` snapping, `±1` frame stepping) exporting to FCPXML 1.10 (default), OpenTimelineIO, Premiere Pro XMEML v4, generic media bundle, and JianYing 5.9.x / CapCut international drafts (JianYing 6.0+ read-only probe, never decrypted).
  - **Merge & Human-Gated Publish**: Multi-clip merge with spec-aware re-encoding, plus a three-gate human confirmation flow for Bilibili drafts.
- **MCP Server & Agent Skill**: Zero-TCP local `stdio` MCP server exposing 12 non-publishing tools (`python -m video_workbench.mcp_server`, frozen sidecar `--mcp`, and `videoworkbench-mcp.cmd`), bundled with `skills/videoworkbench/SKILL.md` and one-click JSON copy in Settings.
- **Bilingual UI (`en-US` / `zh-CN`)**: Live zero-restart switching across the entire desktop app and OS-locale auto-detection on clean first launch.
- **Zero-Friction Packaging & Supply-Chain Hygiene**: GitHub Actions `windows-latest` NSIS installer + portable ZIP + `SHA256SUMS.txt`, bundled LGPL FFmpeg (zero GPL binaries), strict CSP (`connect-src 'none'`), zero TCP listeners, and automated privacy scanning (`scripts/scan_privacy.py`).

### Fixed

- Added custom edit context menu (cut/copy/paste/select-all) and clipboard read IPC for text inputs inside the frameless desktop shell.
- Added Win32 `SHChangeNotify` and race guards when syncing dynamic shortcut and taskbar icons on theme/accent switch.
- Canonicalized Windows 8.3 short paths in desktop smoke and package probes.

[1.1.0]: https://github.com/cunnak/sublate/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/cunnak/sublate/releases/tag/v1.0.0
