# Changelog

All notable changes to **Sublate** *(formerly VideoWorkbench)* are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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

[1.0.0]: https://github.com/cunnak/sublate/releases/tag/v1.0.0
