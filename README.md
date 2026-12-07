# Sublate *(formerly VideoWorkbench)*

**English** | [简体中文](README.zh-CN.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Platform: Windows x64](https://img.shields.io/badge/platform-Windows%20x64-0078D6.svg)](#platform-support)
[![MCP: stdio](https://img.shields.io/badge/MCP-stdio-4B32C3.svg)](#mcp-server-for-agents)
[![Releases](https://img.shields.io/github/v/release/cunnak/videoworkbench?label=release)](https://github.com/cunnak/videoworkbench/releases)

## 3-Second Positioning

**Sublate (*Aufhebung*: negate, preserve, elevate) — Local-first AI Video Workbench for Deep Creators**

One desktop window that takes a video from URL to a finished edit decision list. Download, transcribe, subtitle, summarize, cut, merge — then hand a real NLE project to DaVinci Resolve, Premiere Pro, or Final Cut, and an Obsidian-ready note package to your knowledge base. Everything runs on your machine: no account, no cloud upload, no telemetry, no TCP listener.

## Workflow Overview

```mermaid
flowchart LR
    A[Ingest] --> B[Local ASR]
    B --> C[Subtitles]
    B --> D[AI Summary + Obsidian]
    D --> E[Source Timeline Clip + NLE]
    C --> E
    E --> F[Merge]
    F --> G[Human-gated Bilibili Draft]
```

Six stages in the left rail, in this order: **Capture** → **Library** → **Subtitles** → **Summary** (which hosts the *Publish to Bilibili* sub-view) → **Clips** → **Merge**, with Settings pinned at the bottom.

## Why VideoWorkbench

There are already good tools in this space. Here is an honest map of where this project differs — and where it does not.

| Compared with | They do well | Where VideoWorkbench differs |
|---|---|---|
| **AutoClip** (`zhouxiaoka/autoclip`, MIT, Tauri + React + FastAPI) | Polished highlight extraction with 36 motion templates, `uvx` one-liner, MCP entry point | VideoWorkbench keeps the *whole* pipeline in one window including local ASR, subtitle editing, note export and NLE delivery; it is not a highlight-only tool, and it ships a Windows installer rather than a `uvx` command |
| **OpenShorts** (`mutonby/openshorts`, MIT) | Docker-first deployment, optional hosted cloud tier, MCP support | VideoWorkbench has no cloud tier at all — no server to deploy, no subscription, no upload. It is a native Windows desktop app with zero TCP listeners |
| **BiliNote** (`JefferyHcool/BiliNote`, MIT) | Strong Bilibili/YouTube note-taking with LLM summaries | VideoWorkbench goes past notes into subtitle QA, clip selection and NLE project export, and it writes an Obsidian package with 1280px frame screenshots and timecode backlinks |
| **OpusClip / Descript** (commercial SaaS) | Best-in-class auto-clipping quality, large model budgets, team collaboration | VideoWorkbench is free, MIT, offline-capable and fully inspectable. It will not match their clip-selection quality out of the box — that is the trade for local-only, zero-cost, zero-upload |
| **DaVinci Resolve / Premiere Pro / CapCut** | Actual editing, color, audio, delivery | VideoWorkbench is not an editor and does not try to be. It does the tedious front half (download → transcript → subtitles → summary → rough cut) and then hands a *real* project file to your editor of choice |

What this project deliberately does **not** do: reproduce a full NLE, auto-publish anything, bundle speech models, or decrypt CapCut/JianYing 6.0+ drafts.

## 3-Minute Quickstart

### Option 1 — Installer (recommended for Windows)

1. Download `VideoWorkbench-Setup-<version>-win-x64.exe` from [Releases](https://github.com/cunnak/videoworkbench/releases).
2. Verify the SHA256 against the bundled `SHA256SUMS.txt` — the procedure is in [SECURITY.md](SECURITY.md).
3. Run the installer. LGPL FFmpeg ships inside the package, so download / transcribe / export / merge work immediately.
4. Launch, paste a Bilibili or YouTube link (or pick a local file), and press **Transcribe**. The speech model downloads on first use (default `large-v3-turbo`, about 1.6 GB) — this is the only large download.

**Windows SmartScreen will warn on first run.** This is a personal open-source project with no commercial code-signing certificate, so the binary carries no reputation yet — SmartScreen flags unknown publishers on reputation, not on detected malware. Check the SHA256 from step 2, then click **More info → Run anyway**. What SmartScreen can and cannot tell you, and how to verify a release independently, is in [SECURITY.md](SECURITY.md).

### Option 2 — From source

```bash
git clone --recurse-submodules https://github.com/cunnak/videoworkbench.git
cd videoworkbench

python -m venv .venv
. .venv/Scripts/activate                                # Windows
pip install -r third_party/bili-scribe/requirements.txt  # upstream bili-scribe deps
pip install -r requirements-wb.txt                       # workbench deps
pip install -r requirements-dev.txt                      # test + lint tooling
pip install pytest                                      # not pinned in any requirements file
python -m playwright install chromium                    # browser tests skip (not pass) without it

python scripts/link_bili_scribe.py                       # junction third_party/bili-scribe -> ./bili_scribe

cd desktop && npm ci && cd ..

cd desktop && npm run build && npm start                 # main Electron desktop shell
```

**`python scripts/link_bili_scribe.py` is not optional.** The upstream package is vendored as the submodule `third_party/bili-scribe`, but `video_workbench` and the whole test suite import it as a top-level `bili_scribe/` package at the repo root. The script creates a Windows directory junction — a real directory entry, not a copy, so there is still exactly one source of truth. Skip it and the first backend start dies with `ModuleNotFoundError: bili_scribe`.

`npm start` launches the Electron shell, which starts `video_workbench.desktop --sidecar-pipe <name>` using the local interpreter. Point it at a different Python with `WB_PYTHON_EXE=C:\path\to\python.exe`. The older `python -m video_workbench.desktop` pywebview entry still exists, but it is the legacy self-check shell, not the public desktop.

Full source setup, the test and lint commands that actually pass, and packaging steps: [docs/development.md](docs/development.md).

### The shortest path through one project

1. **Capture** — paste a BV / av / ep / ss / collection link, a YouTube video or Playlist link, or import a local file.
2. **Library** — pick the item, run **Transcribe**, then open **Subtitles** to edit text and run the QA pass.
3. **Summary** — generate, then refine a version you like.
4. **Clips** — generate candidates, adjust cut points (2-second snapping, ±1 frame), preview, export. Deliver as an NLE project.
5. **Merge** — join several finished cuts into one; mismatched specs trigger a precise re-encode.
6. **Publish** — turn a summary into a draft, pass the three human gates (content / account / cadence), tick the confirmation box, then post the note. **Only publishing is irreversible.**

## What It Actually Does

### Input

- **Bilibili** — BV / av / ep / ss / collection links, with optional logged-in quality tiers.
- **YouTube as a first-class citizen** — single video (`watch?v=`, `youtu.be/`, `shorts/`, `live/`) and playlists (`playlist?list=`). Chapters are parsed and stored. When official human subtitles exist they are reused by default (original → Chinese → English track priority), skipping local Whisper; auto-generated subtitles still go through local Whisper unless you explicitly opt into reuse.
- **Local video and audio files.**

### Local ASR and subtitles

faster-whisper runs on your machine. CUDA is used when present; otherwise it falls back to CPU with a thread cap and records `gpu_fallback` in the job notes. Subtitle editing includes QA, AI-assisted optimization, translation (with optional bilingual output and a glossary) and style presets.

### Summary and the Obsidian note package

Summaries come from whatever LLM you configure — a local Ollama or LM Studio endpoint needs no API key, and any OpenAI-compatible gateway works via BYOK. Summary language follows the UI, the source, or an explicit `zh-CN` / `en-US` setting.

**Export note package** produces `<title>.md` plus an `assets/` folder (or the same structure as a ZIP):

- Frames sampled along the summary timeline, up to 16 by default (RPC cap 64), first and last always kept, exported at **1280px** wide, JPEG quality 85, named `frame_{idx:03d}_{mm}m{ss}s.jpg`.
- Fixed **10-key frontmatter**: `title`, `source_url`, `platform`, `author`, `duration`, `role`, `model`, `summary_version`, `exported_at`, `tags`.
- **Timecode backlinks** — Bilibili `https://www.bilibili.com/video/{bvid}?t={sec}` (with `&p={page_no}` for multi-part), YouTube `https://youtu.be/{external_id}?t={sec}`, and plain `[mm:ss]` / `[h:mm:ss]` anchors for local files.
- **Collection MOC** — generate an overview across a collection or playlist and export it as frontmatter plus body plus a linked per-episode index.

### NLE delivery — 5 channels, FCPXML by default

| Channel | Target | Timeline | Multi-select join | Notes |
|---|---|---|---|---|
| `fcpxml` (default) | FCPXML 1.10 — DaVinci Resolve, Premiere and others | yes | yes | linked audio/video |
| `otio` | OpenTimelineIO — DaVinci Resolve and others | yes | yes | linked audio/video |
| `premiere_xml` | Adobe Premiere Pro XMEML v4 | yes | yes | linked audio/video |
| `bundle` | Generic fallback package (media + subtitles + copy) | — | — | copies media |
| `jianying` | CapCut / JianYing draft | yes | — | JianYing 5.9.x and CapCut international only |

Professional channels do not embed a subtitle track; when the project has subtitles, a sibling `.srt` is generated aligned to the clip's zero point. **JianYing 6.0+ drafts are probed read-only — no decryption, no reverse engineering, no cracking.**

### MCP server for agents

A separate stdio process exposes 12 tools: `get_workbench_info`, `list_projects`, `get_project`, `ingest_video`, `transcribe_video`, `summarize_video`, `extract_clips`, `export_subtitle`, `export_nle`, `export_markdown_note`, `get_job_status`, `cancel_job`.

Three entry points, one implementation:

| Entry | Use |
|---|---|
| `python -m video_workbench.mcp_server` | development (the repo's `.mcp.json` uses this) |
| `<install>\resources\sidecar\VideoWorkbenchSidecar.exe --mcp` | packaged desktop build |
| `<install>\resources\videoworkbench-mcp.cmd` | same, with a cmd shim for clients that need `.cmd` |

Paste this into Claude Code, Cursor or Antigravity (`mcpServers` block), adjusting the path to the one on your machine:

```json
{
  "mcpServers": {
    "videoworkbench": {
      "command": "C:\\Users\\<you>\\AppData\\Local\\Programs\\VideoWorkbench\\resources\\videoworkbench-mcp.cmd",
      "args": []
    }
  }
}
```

You do not have to guess that path: **Settings → MCP Integration** in the app renders the exact launch command the main process resolved on this machine, with a **Copy JSON Config** button. The same card shows which of the three entries above is currently in play.

For a source checkout, the dev form is enough (run it from the repo root):

```json
{ "mcpServers": { "videoworkbench": { "command": "python", "args": ["-m", "video_workbench.mcp_server"] } } }
```

Agent-facing usage notes live in [skills/videoworkbench/SKILL.md](skills/videoworkbench/SKILL.md).

Hard boundaries on this path: pure local stdio with **zero TCP listeners**; **zero `publish.*` tools** — an agent cannot publish anything; stdout carries only valid JSON-RPC lines and all logging goes to stderr; handshake is lazy, so `initialize` / `tools/list` / `ping` create no database and write nothing.

The same pipeline is available from the shell, for scripted or batch work:

```bash
python -m video_workbench.cli info                                   # environment and dependency status
python -m video_workbench.cli run --url <BV|YouTube URL>             # full single-draft loop in one command
python -m video_workbench.cli transcribe <project_id>                # transcribe an existing project
python -m video_workbench.cli summarize <project_id> --role <role>   # generate a summary
python -m video_workbench.cli clip <project_id> --count 6 --export 3 # pick candidates and export 3
```

`--json` prints one line of JSON with logs on stderr; `--timeout` caps the wait; `--config` points at a non-default `workbench.json`.

### Bilingual UI

`zh-CN` and `en-US` switch live with no restart. A clean first launch picks the language from the OS.

## Privacy and Data

- **Zero telemetry.** No analytics, no crash reporting, no usage reporting, no self-hosted endpoint.
- **Zero TCP listeners.** The desktop shell exposes no HTTP/WS port. Renderer ↔ backend uses a Windows Named Pipe; media reads go through the read-only `wb-media://` protocol. You can verify: `Get-NetTCPConnection -State Listen | Where-Object OwningProcess -in (Get-Process VideoWorkbench,VideoWorkbenchSidecar).Id` should be empty.
- **Strict CSP.** The renderer runs `connect-src 'none'` — the page itself cannot fetch, XHR or open a WebSocket. `nodeIntegration` is off and `contextIsolation` is on.
- **Data locations.** Config `~/.video-workbench/workbench.json` (single file, the only source of truth, with a top-level `schema_version`), database `~/.video-workbench/wb.db`, Bilibili credentials `~/.video-workbench/key.bin`. This project **never creates and never writes** `~/.bili-scribe/`.
- **Outbound traffic is user-initiated only**: downloading a video, fetching a speech model, calling the LLM you configured, checking for updates. There is no server of ours in the path.

Details and the vulnerability-reporting process: [SECURITY.md](SECURITY.md).

## Platform Support

**Windows x64** is the supported target. The release pipeline builds an NSIS installer and a portable ZIP on `windows-latest`, bundles LGPL FFmpeg (zero GPL binaries), and publishes `SHA256SUMS.txt` alongside. The legacy `pyinstaller` shell exists for development self-checks only and is not the public distribution.

macOS and Linux are not built or tested.

## Documentation

| Document | Contents |
|---|---|
| [docs/architecture.md](docs/architecture.md) | Process model, Named Pipe transport, sidecar, byte-locked boundaries, directory map |
| [docs/development.md](docs/development.md) | Source setup, tests, lint, static gates, packaging and acceptance commands |
| [CONTRIBUTING.md](CONTRIBUTING.md) | How to report, propose and submit changes |
| [SECURITY.md](SECURITY.md) | Threat model, data locations, release verification |
| [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) | Bundled components, licenses, FFmpeg provenance and hashes |
| [docs/roadmap/00-overview.md](docs/roadmap/00-overview.md) | Roadmap index |

## Upstream Attribution

The summary engine in this project started as a fork of [**bili-scribe**](https://github.com/cunnak/bili-scribe) (MIT), which is vendored as a git submodule under `third_party/bili-scribe/`. Credit for the original pipeline design, the role system and the note-cache layout belongs there.

The relationship is deliberately narrow, so that the two projects cannot corrupt each other:

- VideoWorkbench runs as its own process with its own config (`~/.video-workbench/workbench.json`) and its own database. It **never creates and never writes** `~/.bili-scribe/`.
- A few vendored files are byte-locked against the upstream originals and guarded by tests. They are not edited to make a check pass.
- Everything built on top of that fork — the Electron shell, the NLE delivery channels, the Obsidian package, the MCP server, the bilingual UI — is new work in this repository, not upstream code.

The upstream project stays usable and independent; installing one does not install or reconfigure the other.

## License

MIT — see [LICENSE](LICENSE). Bundled third-party components keep their own licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
