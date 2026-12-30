<div align="center">
  <img src="docs/assets/sublate-mark.svg" alt="Sublate Logo" width="96" height="96" />

  <h1>Sublate</h1>

  <p>
    <strong>Local-first AI Video Workbench for Deep Creators.</strong><br/>
    URL to transcript, subtitles, Obsidian note package, and linked FCPXML / OTIO timelines — in one offline-capable Windows desktop window.
  </p>

  <p>
    <a href="https://github.com/cunnak/sublate/releases"><img src="https://img.shields.io/github/v/release/cunnak/sublate?label=release&color=5B9BD5" alt="Latest Release" /></a>
    <a href="https://github.com/cunnak/sublate/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/cunnak/sublate/ci.yml?branch=main&label=CI" alt="CI Status" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT" /></a>
    <a href="#platform-support"><img src="https://img.shields.io/badge/platform-Windows%20x64-0078D6.svg" alt="Platform: Windows x64" /></a>
    <a href="#mcp-server-for-agents"><img src="https://img.shields.io/badge/MCP-stdio%20%C2%B7%2012%20tools-4B32C3.svg" alt="MCP: stdio" /></a>
  </p>

  <p>
    <strong>English</strong> &nbsp;|&nbsp; <a href="README.zh-CN.md">简体中文</a>
    &nbsp;&nbsp;·&nbsp;&nbsp;
    <a href="#3-minute-quickstart">Quickstart</a>
    &nbsp;·&nbsp;
    <a href="#interface-gallery">Screenshots</a>
    &nbsp;·&nbsp;
    <a href="#mcp-server-for-agents">MCP &amp; CLI</a>
    &nbsp;·&nbsp;
    <a href="CHANGELOG.md">Changelog</a>
    &nbsp;·&nbsp;
    <a href="SECURITY.md">Security</a>
  </p>

  <br/>

  <img src="docs/assets/en/demo-en.gif" alt="Sublate desktop walkthrough: Subtitles, AI Summary, Clips & NLE delivery, and live skin/accent switching" width="100%" />
</div>

<br/>

## Positioning

One desktop window that takes a long-form video from URL to a finished edit decision list: download, transcribe, subtitle, summarize, cut, merge — then hand a real NLE project to **DaVinci Resolve**, **Premiere Pro**, or **Final Cut**, and an **Obsidian-ready note package** to your knowledge base.

Everything stays on your machine: **no account, no cloud upload, no telemetry, zero TCP listeners**.

## Workflow Overview

```mermaid
flowchart LR
    A[Capture] --> B[Local ASR]
    B --> C[Subtitles + QA]
    B --> D[AI Summary + Obsidian]
    D --> E[Source Timeline Clips + NLE]
    C --> E
    E --> F[Merge]
    F --> G[Human-gated Bilibili Draft]
```

Six stages across the top workbench bar, in order: **Capture** → **Library** → **Subtitles** → **Summary** (which also hosts the *Publish to Bilibili* view) → **Clips** → **Merge**, with Settings, Command Palette, and the live Skin & Custom Accent menu in the top bar.

## Interface Gallery

Sublate ships with three built-in skins (**Studio** dark, **Ark** obsidian, **Exhibition** crisp paper) plus `System` auto-follow and 8 curated accent presets with a custom color picker — updating the window, taskbar, and shortcut icons live on Windows.

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/en/subtitle-studio.png" alt="Subtitles stage in Studio dark skin" />
      <br/><sub><strong>Subtitles &amp; QA (Studio)</strong> — synced playback, live subtitle overlay, bilingual glossary &amp; QA</sub>
    </td>
    <td width="50%">
      <img src="docs/assets/en/summary-exhibition.png" alt="Summary stage in Exhibition light skin" />
      <br/><sub><strong>AI Summary &amp; Obsidian (Exhibition)</strong> — versioned drafts, structured timeline &amp; 1280px note package</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/assets/en/clips-ark.png" alt="Clips and NLE delivery in Ark skin" />
      <br/><sub><strong>Clips &amp; NLE Delivery (Ark)</strong> — audio waveform timeline, ±1 frame cuts &amp; 5-channel handoff</sub>
    </td>
    <td width="50%">
      <img src="docs/assets/en/theme-palette.png" alt="Live skins and custom accent palette" />
      <br/><sub><strong>Adaptive Skins &amp; Palette</strong> — Studio / Ark / Exhibition + custom accent synced to Windows icons</sub>
    </td>
  </tr>
</table>

## Why Sublate

There are already good tools in this space. Here is an honest map of where Sublate differs — and where it does not.

| Compared with | They do well | Where Sublate differs |
|---|---|---|
| **AutoClip** (`zhouxiaoka/autoclip`, MIT) | Polished highlight extraction with 36 motion templates, `uvx` one-liner, MCP entry point | Sublate keeps the *whole* pipeline in one window — local ASR, subtitle QA, Obsidian note export, and NLE handoff. It is not a highlight-only tool, and it ships a Windows installer rather than a `uvx` server |
| **OpenShorts** (`mutonby/openshorts`, MIT) | Docker-first deployment, optional hosted cloud tier, MCP support | Sublate has no cloud tier at all — no server to deploy, no subscription, no upload. It is a native Windows desktop app with zero TCP listeners |
| **BiliNote** (`JefferyHcool/BiliNote`, MIT) | Strong Bilibili/YouTube note-taking with LLM summaries | Sublate goes past notes into subtitle QA, rough-cut selection, and NLE project export, while still writing an Obsidian package with 1280px keyframes and timecode backlinks |
| **OpusClip / Descript** (commercial SaaS) | Best-in-class auto-clipping quality, large model budgets, team collaboration | Sublate is free, MIT, offline-capable, and inspectable. It will not match their auto-clipping quality out of the box — that is the trade for local-only, zero-cost, zero-upload |
| **DaVinci Resolve / Premiere Pro / CapCut** | Actual editing, color, audio, delivery | Sublate is not an editor and does not try to be. It handles the repetitive front half (download → transcript → subtitles → summary → rough cut) and hands a *real* project file to your editor |

What Sublate deliberately does **not** do: reproduce a full NLE, auto-publish anything, bundle speech models, or decrypt CapCut/JianYing 6.0+ drafts.

## 3-Minute Quickstart

### Option 1 — Windows Installer (recommended)

1. Download `Sublate-Setup-<version>-win-x64.exe` (or `Sublate-<version>-win-x64-portable.zip`) from [Releases](https://github.com/cunnak/sublate/releases).
2. Verify the SHA256 against the release's `SHA256SUMS.txt` — copy-paste PowerShell commands are in [SECURITY.md](SECURITY.md).
3. Run the installer. LGPL FFmpeg ships inside the package, so ingest, transcribe, export, and merge work immediately.
4. Launch **Sublate**, paste a Bilibili or YouTube link (or pick a local file), and press **Transcribe**. The speech model downloads on first use (default `large-v3-turbo`, ~1.6 GB) — this is the only large download.

> **Note on Windows SmartScreen:** Sublate is a personal open-source project without a commercial code-signing certificate, so Windows SmartScreen may warn on first run because the publisher has no reputation history yet. Verify the SHA256 against `SHA256SUMS.txt`, then click **More info → Run anyway**. Full verification and build provenance details are in [SECURITY.md](SECURITY.md).

### Option 2 — From source

```bash
git clone --recurse-submodules https://github.com/cunnak/sublate.git
cd sublate

python -m venv .venv
. .venv/Scripts/activate                                # Windows
pip install -r third_party/bili-scribe/requirements.txt  # upstream bili-scribe deps
pip install -r requirements-wb.txt                       # workbench deps
pip install -r requirements-dev.txt                      # test + lint tooling
pip install pytest                                      # not pinned in any requirements file
python -m playwright install chromium                    # browser tests skip (not pass) without it

python scripts/link_bili_scribe.py                       # junction third_party/bili-scribe -> ./bili_scribe

cd desktop && npm ci && npm run build && npm start       # main Electron desktop shell
```

<details>
<summary>Why <code>scripts/link_bili_scribe.py</code> is required &amp; interpreter notes</summary>

`python scripts/link_bili_scribe.py` is not optional. The upstream package is vendored as the submodule `third_party/bili-scribe`, while `video_workbench` and the test suite import it as a top-level `bili_scribe/` package at the repository root. The script creates a Windows directory junction (a real directory entry, not a copy, keeping one source of truth). Skipping it fails backend startup with `ModuleNotFoundError: bili_scribe`.

`npm start` launches the Electron shell, which starts `video_workbench.desktop --sidecar-pipe <name>` using the local interpreter. Point it at a different Python with `WB_PYTHON_EXE=C:\path\to\python.exe`. Full source setup, tests, static gates, and packaging steps live in [docs/development.md](docs/development.md).

</details>

### Shortest path through one project

1. **Capture** — paste a Bilibili (`BV`/`av`/`ep`/`ss`/collection) link, a YouTube video or Playlist link, or import a local file.
2. **Library** — pick the item, run **Transcribe**, then open **Subtitles** to edit text and run QA.
3. **Summary** — generate a draft, iterate on versions, or export an Obsidian note package.
4. **Clips** — generate candidates, adjust cut points (`2s` snapping, `±1` frame), preview, and deliver as an NLE project.
5. **Merge** — join finished cuts into one output; mismatched specs trigger a precise re-encode.
6. **Publish** — turn a summary into a Bilibili draft, pass the three human gates (content / account / cadence), tick confirmation, and post. **Only publishing is irreversible.**

## Capabilities

### Input

- **Bilibili** — `BV` / `av` / `ep` / `ss` / collection links, with optional logged-in quality tiers.
- **YouTube as a first-class citizen** — single video (`watch?v=`, `youtu.be/`, `shorts/`, `live/`) and playlists (`playlist?list=`). Chapters are parsed and stored. Official human subtitles are reused by default (original → Chinese → English track priority), skipping local ASR; auto-generated subtitles go through local ASR unless you opt into reuse.
- **Local video and audio files.**

### Local ASR and Subtitles

`CrispASR` runs locally (its inference runtime is downloaded on demand). Vulkan GPU acceleration is used when available, with automatic CPU fallback. Subtitle editing includes QA checks, AI-assisted optimization, translation (with optional bilingual output and a glossary), and style presets.

### AI Summary and Obsidian Note Package

Summaries use whatever LLM you configure — a local **Ollama** or **LM Studio** endpoint requires zero API keys, and any OpenAI-compatible gateway works via BYOK. Summary language follows the UI, the source language, or an explicit `zh-CN` / `en-US` setting.

**Export note package** produces `<title>.md` plus an `assets/` folder (or the same layout as a ZIP):

- Keyframes sampled along the summary timeline, up to 16 by default (RPC cap 64), first and last always kept, exported at **1280px** wide, JPEG quality 85 (`frame_{idx:03d}_{mm}m{ss}s.jpg`).
- Fixed **10-key frontmatter**: `title`, `source_url`, `platform`, `author`, `duration`, `role`, `model`, `summary_version`, `exported_at`, `tags`.
- **Timecode backlinks** — Bilibili `https://www.bilibili.com/video/{bvid}?t={sec}` (with `&p={page_no}` for multi-part), YouTube `https://youtu.be/{external_id}?t={sec}`, and `[mm:ss]` / `[h:mm:ss]` anchors for local files.
- **Collection MOC** — generate an overview across a collection or playlist and export frontmatter, body, and linked per-episode index.

### NLE Delivery — 5 Channels, FCPXML by Default

| Channel | Target | Timeline | Multi-select join | Notes |
|---|---|---|---|---|
| `fcpxml` (default) | FCPXML 1.10 — DaVinci Resolve, Premiere Pro, Final Cut | yes | yes | linked audio/video |
| `otio` | OpenTimelineIO — DaVinci Resolve and others | yes | yes | linked audio/video |
| `premiere_xml` | Adobe Premiere Pro XMEML v4 | yes | yes | linked audio/video |
| `bundle` | Generic fallback package (media + subtitles + copy) | — | — | copies media |
| `jianying` | CapCut / JianYing draft | yes | — | JianYing 5.9.x and CapCut international only |

Professional channels do not embed a subtitle track; when the project has subtitles, a sibling `.srt` is generated aligned to clip zero. **JianYing 6.0+ drafts are probed read-only — no decryption, no reverse engineering, no cracking.**

### MCP Server for Agents

A standalone `stdio` process exposes **12 non-publishing tools**: `get_workbench_info`, `list_projects`, `get_project`, `ingest_video`, `transcribe_video`, `summarize_video`, `extract_clips`, `export_subtitle`, `export_nle`, `export_markdown_note`, `get_job_status`, `cancel_job`.

> *Legacy identifier note:* Internal package/executable names (`video_workbench`, `VideoWorkbenchSidecar.exe`, `videoworkbench-mcp.cmd`, and `~/.video-workbench/`) are intentionally preserved for backward compatibility across upgrades.

| Entry | Use |
|---|---|
| `python -m video_workbench.mcp_server` | development (used by the repo's `.mcp.json`) |
| `<install>\resources\sidecar\VideoWorkbenchSidecar.exe --mcp` | packaged desktop build |
| `<install>\resources\videoworkbench-mcp.cmd` | same, with a `.cmd` shim for clients that need it |

Paste into Claude Code, Cursor, or Antigravity (`mcpServers`), adjusting the install path — or click **Copy JSON Config** inside **Settings → MCP Integration** to copy the exact resolved path on your machine:

```json
{
  "mcpServers": {
    "sublate": {
      "command": "C:\\Users\\<you>\\AppData\\Local\\Programs\\Sublate\\resources\\videoworkbench-mcp.cmd",
      "args": []
    }
  }
}
```

From a source checkout (run from the repo root):

```json
{ "mcpServers": { "sublate": { "command": "python", "args": ["-m", "video_workbench.mcp_server"] } } }
```

Agent usage protocol: [skills/videoworkbench/SKILL.md](skills/videoworkbench/SKILL.md). Hard boundaries: pure local `stdio` with **zero TCP listeners**; **zero `publish.*` tools**; `stdout` emits only valid JSON-RPC lines while logs go to `stderr`; lazy handshake (`initialize` / `tools/list` / `ping` write nothing to disk).

### Scriptable CLI

```bash
python -m video_workbench.cli info                                   # environment and dependency status
python -m video_workbench.cli run --url <BV|YouTube URL>             # full single-draft loop in one command
python -m video_workbench.cli transcribe <project_id>                # transcribe an existing project
python -m video_workbench.cli summarize <project_id> --role <role>   # generate a summary
python -m video_workbench.cli clip <project_id> --count 6 --export 3 # pick candidates and export 3
```

`--json` prints single-line JSON with logs on `stderr`; `--timeout` caps the wait; `--config` points at a custom `workbench.json`.

### Bilingual UI &amp; Adaptive Themes

`en-US` and `zh-CN` switch live with no restart (clean first launch detects the OS locale). Three skins (`Studio`, `Ark`, `Exhibition`) plus `System` follow and 8 curated accents + custom color picker sync live to window chrome, taskbar, and Windows shortcuts.

## Privacy and Data

- **Zero telemetry.** No analytics, no crash reporting, no usage tracking, no self-hosted server.
- **Zero TCP listeners.** The desktop shell exposes no HTTP/WS port. Renderer ↔ backend communicates over a Windows Named Pipe; media reads go through read-only `wb-media://`. Verify yourself while running:
  ```powershell
  Get-NetTCPConnection -State Listen | Where-Object OwningProcess -in (Get-Process Sublate,VideoWorkbenchSidecar).Id
  ```
  (The output should be empty.)
- **Strict CSP.** The renderer runs `connect-src 'none'` — the page cannot `fetch`, `XHR`, or open a WebSocket. `nodeIntegration` is off and `contextIsolation` is on.
- **Data locations.** Config `~/.video-workbench/workbench.json` (single source of truth with `schema_version`), database `~/.video-workbench/wb.db`, Bilibili credentials `~/.video-workbench/key.bin`. Sublate **never creates and never writes** `~/.bili-scribe/`.
- **Outbound traffic**: downloading a video, fetching a speech model or the CrispASR runtime, or calling your configured LLM endpoint happens when you use those features. **By default, the desktop app checks GitHub Releases for updates once every 24 hours** (read-only version check; never auto-downloads or installs, sends no media/cookies/API keys). You can turn it off anytime via **Settings → Check for updates at startup** (`auto_check_updates=false`).

Threat model and release verification steps: [SECURITY.md](SECURITY.md).

## Platform Support

**Windows x64** is the supported target. GitHub Actions builds the NSIS installer and portable ZIP on `windows-latest`, bundles LGPL FFmpeg (zero GPL binaries), and publishes `SHA256SUMS.txt` alongside every release.

macOS and Linux are not currently built or tested.

## Documentation

| Document | Contents |
|---|---|
| [docs/architecture.md](docs/architecture.md) | Process model, Named Pipe transport, sidecar, byte-locked boundaries, directory map |
| [docs/development.md](docs/development.md) | Source setup, tests, lint, static gates, packaging, and acceptance commands |
| [CONTRIBUTING.md](CONTRIBUTING.md) | How to report issues, propose features, and submit PRs |
| [CHANGELOG.md](CHANGELOG.md) | Release history |
| [SECURITY.md](SECURITY.md) | Threat model, data locations, SHA256 &amp; SmartScreen verification |
| [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) | Bundled components, font licenses, FFmpeg provenance and hashes |

## Upstream Attribution

The summary engine originated as a fork of [**bili-scribe**](https://github.com/cunnak/bili-scribe) (MIT), vendored as a git submodule under `third_party/bili-scribe/`. Credit for the original pipeline design, role system, and note-cache layout belongs there.

The boundary is deliberately narrow so neither project can corrupt the other:

- Sublate runs as its own process with its own config (`~/.video-workbench/workbench.json`) and database, and **never creates or writes** `~/.bili-scribe/`.
- Vendored upstream files are byte-locked and guarded by tests.
- Everything built on top — the Electron desktop shell, adaptive skins and icons, NLE delivery channels, Obsidian note package, MCP server, and bilingual UI — is new work in this repository.

## License

[MIT](LICENSE). Bundled third-party components and fonts keep their own licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
