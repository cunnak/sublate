# Third-Party Notices

This repository is distributed under the MIT License (see `LICENSE`). The following third-party components are bundled with the desktop application and are **not** relicensed under the repository's MIT License. Their own terms apply.

## Fonts

### Geist Sans / Geist Mono

- **Files:** `desktop/assets/fonts/Geist-Variable.woff2`, `desktop/assets/fonts/GeistMono-Variable.woff2`
- **Copyright:** Copyright (c) 2023 Vercel, Inc. and contributors.
- **License:** SIL Open Font License, Version 1.1 (OFL-1.1).
- **Source / package version:** `geist@1.9.2` (npm package `geist`, https://www.npmjs.com/package/geist), files copied from `dist/fonts/geist-sans/Geist-Variable.woff2` and `dist/fonts/geist-mono/GeistMono-Variable.woff2`.
- **License text:** `desktop/assets/fonts/licenses/Geist-OFL-1.1.txt`.
- **Notes:** The font files are bundled unmodified for offline UI rendering. OFL-1.1 permits embedding and redistribution as part of a larger work; the font files may not be sold by themselves, and any modified version must not use the reserved font name.

### MiSans

- **Files:** `desktop/assets/fonts/MiSans-Regular.woff2`, `desktop/assets/fonts/MiSans-Medium.woff2`, `desktop/assets/fonts/MiSans-Semibold.woff2`
- **Copyright / owner:** 小米科技有限责任公司 (Xiaomi Technology Co., Ltd.).
- **Source / version:** Official MiSans distribution package `MiSans.zip` from the official Xiaomi HyperOS font download page (https://hyperos.mi.com/font/zh/download/), download endpoint `https://hyperos.mi.com/font-download/MiSans.zip`; archive metadata: Last-Modified 2023-10-19, size 227,880,072 bytes. Files copied from `MiSans/woff2/MiSans-{Regular,Medium,Semibold}.woff2` in that archive.
- **License:** 《MiSans 字体知识产权许可协议》 (MiSans Font Intellectual Property License Agreement). The official license PDF is bundled at `desktop/assets/fonts/licenses/MiSans-LICENSE.pdf`; official page: https://hyperos.mi.com/font/zh/download/.
- **Key constraints:**
  - MiSans is **not** licensed under the MIT License and is **not** relicensed by this repository.
  - The font files are bundled unmodified. Do not modify, rename, or create derivative glyphs from the MiSans font.
  - Do not redistribute MiSans as a standalone font package; it may only be used as an embedded UI font within this software as permitted by the MiSans license.
  - The copyright and license notice must be retained in the application's "About" / third-party notices.
- **Application notice (also shown in 设置 → 关于):** 本软件界面中文字体使用了小米 MiSans 字体，该字体归小米科技有限责任公司所有并遵循《MiSans 字体知识产权许可协议》，不适用本软件的 MIT 开源再授权。

## JavaScript Dependencies

The desktop renderer uses MIT/ISC-licensed packages, including Radix UI primitives (`@radix-ui/react-*`, MIT) and `lucide-react` (ISC). Their full license texts are available in `desktop/node_modules` after installation and in each package's repository. The desktop application's dependency tree is checked for GPL/AGPL licenses as part of the M1 quality gates.

## Bundled FFmpeg (LGPL)

The Windows distribution bundles an FFmpeg build so the application works offline out of the box (no separate FFmpeg installation required).

- **Bundled files:** `resources/ffmpeg/bin/ffmpeg.exe`, `resources/ffmpeg/bin/ffprobe.exe`
  (source in the repository build tree: `desktop/ffmpeg/bin/`, mounted by `desktop/electron-builder.yml` under `extraResources`).
- **Build:** `BtbN/FFmpeg-Builds`, release tag `autobuild-2026-12-04-12-45`, asset `ffmpeg-n9.1-10-g918444b930-win64-lgpl-9.1.zip` (variant `win64-lgpl`, static — **not** `gpl`, **not** `gpl-shared`).
- **Download URL:** https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-12-04-12-45/ffmpeg-n9.1-10-g918444b930-win64-lgpl-9.1.zip
- **License:** GNU Lesser General Public License, version 3 (LGPL-3.0), as printed by `ffmpeg -L`:
  > GNU Lesser General Public License as published by the Free Software Foundation; either version 3

  Canonical license text: https://www.gnu.org/licenses/lgpl-3.0.txt

### Exact pinned artifacts and checksums

| Artifact | Bytes | SHA256 |
|---|---|---|
| `ffmpeg-n9.1-10-g918444b930-win64-lgpl-9.1.zip` | 178,512,785 | `888152c46c2512167b1db36ba21a8cbcfcbec38e66a656d43b5b45aee810082f` |
| `ffmpeg.exe` | 138,397,184 | `347f4d04c3741d8cc01b4c6b7d9881b2ac6fc9897d90f59c18a487df61da4233` |
| `ffprobe.exe` | 138,182,144 | `5010a84a6c51f9eaf44487de7d7292d8f3a4a81b56f6c3ebd4c0f097a01d68db` |

These are the values the release pipeline verifies before packaging; the recorded probe is `build/accept/phase2_s1/lgpl-ffmpeg-probe.json`.

### Version and component versions

```text
ffmpeg version n9.1-10-g918444b930-20261204 Copyright (c) 2000-2026 the FFmpeg developers
libavcodec   63. 24.100
libavformat  63. 16.100
libavutil    61. 19.100
```

### No GPL components

This build contains **no GPL-licensed code**. That is verified three independent ways on the actual bundled binary, not assumed from the variant name:

1. `ffmpeg -version` configuration line contains **no** `--enable-gpl`;
2. the configuration line carries explicit disables — `--disable-libx264`, `--disable-libx265`, `--disable-libxvid`, `--disable-libxavs2`;
3. `ffmpeg -encoders` lists **neither** `libx264` **nor** `libx265`.

> **Note on `--enable-lgpl`:** BtbN's LGPL builds do **not** print an `--enable-lgpl` literal. Absence of that string is not evidence of a GPL build. The three checks above are the correct test, and `ffmpeg -L` is the authoritative license statement.

### Bundled encoder/decoder surface (informational)

Because x264/x265 are absent, H.264 output goes through one of the non-GPL encoders the build does provide: `h264_mf` (Windows Media Foundation), `libopenh264` (Cisco OpenH264, BSD-2-Clause), or hardware encoders `h264_nvenc` / `h264_amf` / `h264_qsv` when the machine supports them. Subtitle burn-in uses the bundled `libass` (ISC, API version `0x1705000`, font provider `directwrite`).

### Source code availability (LGPL compliance)

The LGPL requires that the corresponding source be available. For the exact binaries bundled here:

- **FFmpeg upstream source, exact commit:** https://github.com/FFmpeg/FFmpeg/tree/918444b930 (release `n9.1`).
- **Build scripts and configuration used to produce this asset:** https://github.com/BtbN/FFmpeg-Builds (release tag `autobuild-2026-12-04-12-45`).
- **Full tarball for the release series:** https://ffmpeg.org/releases/ (FFmpeg `n9.1` source).

If you need the source in another form, open an issue in this repository and it will be provided.

### Relinking / replacement

FFmpeg here is a **separate executable invoked as a child process** by the Python sidecar; it is not linked into `Sublate.exe` or into any bundled DLL. It is therefore mere aggregation, and you may replace it freely:

- **In-app override:** 设置 → 外部工具 → FFmpeg 路径 lets you point at your own `ffmpeg.exe`; the bundled copy is then unused.
- **On disk:** replace `resources/ffmpeg/bin/ffmpeg.exe` and `ffprobe.exe` in an installed copy or in the portable folder with your own build. Keep the file names — nothing else needs to change.

### Known licensing note: libopenh264

This build enables `libopenh264` (Cisco OpenH264, BSD-2-Clause). Cisco's royalty-free patent grant is written for binaries **obtained from Cisco**; this bundled copy is statically linked from source by the upstream build service rather than downloaded from Cisco. This notice records that fact rather than asserting a patent position either way. If your use requires an unambiguous patent posture, set the FFmpeg path to your own build, or export with `WB_DISABLE_HWENC=1` and an encoder configuration that avoids `libopenh264`.

---

## Python Sidecar Dependencies

The desktop application runs its media/ASR/export work in a dedicated frozen Python sidecar (`VideoWorkbenchSidecar.exe`, produced by `video_workbench_sidecar.spec`). The following third-party Python packages are bundled inside it. Versions are the ones actually resolved in the build environment; each project's own license applies and none is relicensed under this repository's MIT License.

| Package | Version at time of writing | License | Role in the sidecar |
|---|---|---|---|
| `faster-whisper` | 1.2.1 | MIT | Speech recognition (ASR) front-end |
| `ctranslate2` | 4.8.4 | MIT | Inference backend used by faster-whisper |
| `onnxruntime` | 1.31.1 | MIT | ONNX runtime (VAD / auxiliary models) |
| `opencv-python-headless` | 5.0.0.93 | MIT, plus an LGPL component (see below) | Face/subject detection for vertical reframing |
| `yt-dlp` | 2026.10.26 | Unlicense | Media download |
| `huggingface_hub` | 2.3.0 | Apache-2.0 | Model download/caching |
| `numpy` | 2.5.4 | BSD-3-Clause | Numerics (waveform peaks, audio arrays) |
| `Pillow` | 13.0.0 | MIT-CMU (HPND) | Cover image composition |
| `pydantic` | 2.14.1 | MIT | RPC parameter validation |
| `PyYAML` | 6.0.3 | MIT | Configuration parsing |
| `requests` | 2.34.2 | Apache-2.0 | HTTP client |
| `tokenizers` | 0.23.3 | Apache-2.0 | Tokenization (transitive, via faster-whisper) |
| `fastapi` | 0.162.0 | MIT | Legacy HTTP dependency of the upstream `bili-scribe` package, declared in `third_party/bili-scribe/requirements.txt` for its optional web/HTTP mode. **Not used by Sublate**: it is absent from `requirements-wb.txt` and is not present in the shipped `resources/sidecar/` tree. The Sublate sidecar (`VideoWorkbenchSidecar.exe`) speaks over a Windows Named Pipe and listens on no TCP port (see `SECURITY.md` §零 TCP 监听端口). |
| `uvicorn` | 0.54.0 | BSD-3-Clause | Legacy ASGI-server dependency of the upstream `bili-scribe` package, declared in `third_party/bili-scribe/requirements.txt` for its optional web/HTTP mode. **Not used by VideoWorkbench**: it is absent from `requirements-wb.txt` and is not present in the shipped `resources/sidecar/` tree. The VideoWorkbench sidecar speaks over a Windows Named Pipe and listens on no TCP port (see `SECURITY.md` §零 TCP 监听端口). |
| `cryptography` | 50.0.2 | Apache-2.0 OR BSD-3-Clause | Credential encryption at rest |
| `qrcode` | 8.2 | BSD | Login QR rendering in the VideoWorkbench sidecar |
| `PyInstaller` | 6.22.3 | GPL-2.0 **with the PyInstaller bootloader exception** | Freezing only — see the note below |

### OpenCV's LGPL component

`opencv-python-headless` ships `opencv_videoio_ffmpeg*.dll`, which is built from FFmpeg under the **LGPL**. It is bundled inside the sidecar as a normal OpenCV wheel component. It carries no GPL code (no x264/x265). Its source is available from the OpenCV project: https://github.com/opencv/opencv and https://github.com/opencv/opencv-python. As with the standalone FFmpeg above, this DLL is a library dependency of OpenCV, not of this repository's own code.

### PyInstaller's license and why it does not affect this distribution

PyInstaller is **GPL-2.0 with a special exception** that explicitly permits the bootloader it embeds into frozen executables to be distributed under any license, including proprietary ones. The bootloader is the only part of PyInstaller present in `VideoWorkbenchSidecar.exe`; PyInstaller's own build-time code is not shipped. This repository's MIT License therefore remains the license of the application code, and the sidecar contains no GPL code from PyInstaller beyond that explicitly-excepted bootloader.

### Deliberately NOT bundled

The following are **excluded** from the sidecar at freeze time (`video_workbench_sidecar.spec` `excludes` plus a second-pass binary filter), and are recorded here so the absence is a decision rather than an accident:

- `av` / `av.libs` — PyAV, which would pull its own FFmpeg libraries (including potentially GPL-linked codecs) into the package.
- `webview`, `pythonnet`, `clr_loader`, `Python.Runtime`, `WebView2Loader` — the legacy pywebview desktop shell's dependencies; the Electron shell does not need them.
- `nvidia`, `nvidia.cublas`, `nvidia.cudnn`, and any CUDA runtime DLLs (`cublas*`, `cudnn*`, `cudart*`, `nvrtc*`, `cufft*`, `cusparse*`, `cusolver*`, `curand*`, `nvjitlink*`) — GPU acceleration is delivered on demand at runtime by the user's own CUDA installation, not shipped in the installer.
- Any `libx264*` / `libx265*` binary — see the zero-GPL section above.

### Full license texts

Package license texts are available in each project's repository and, after `pip install`, under the corresponding `*.dist-info/licenses/` directory in the build environment. This repository ships the two fonts' license texts directly (paths listed above) because fonts are redistributed as standalone files; Python package licenses are not duplicated here.

---

## ASR Engines and Model Weights (multi-engine roadmap)

`docs/decisions-asr-multi-engine.md` plans three speech-recognition engines behind one `ASREngine` interface:
`faster-whisper` (shipped today), Parakeet-TDT-v3, and Qwen3-ASR. **Model weights in this section are never
bundled** — they are downloaded on demand by the user into the model folder. The `sherpa-onnx` runtime itself
*is* bundled (see above); the weights are not. Every entry is recorded here because the decision record (§0.2)
requires every new runtime and every new model weight to be registered before it can ship.

### Runtime

| Component | License | Status | Role |
|---|---|---|---|
| `sherpa-onnx` (k2-fsa/sherpa-onnx) | Apache-2.0 | **bundled** in the sidecar (`>=2.0.4,<3.0`) | ONNX runtime wrapper for the Parakeet-TDT and Qwen3-ASR engines (replaces the discarded llama.cpp path) |

Source: https://github.com/k2-fsa/sherpa-onnx. The project is Apache-2.0 and contains no GPL/AGPL binaries on
the Windows x64 CPU wheels we ship. The zero-GPL gate in `scripts/accept_desktop_package.py` covers this
package the same way it covers every other sidecar dependency.

Since Phase 2 the package is bundled: `requirements-wb.txt` declares `sherpa-onnx>=2.0.4,<3.0`,
`video_workbench_sidecar.spec` collects it (`_WANT` + the `video_workbench.workers.asr_engines`
hiddenimports), and `scripts/accept_desktop_package.py` refuses a sidecar that ships the native module
without the `onnxruntime` DLLs beside it. The same gate module carries a separate
`check_sidecar_tokenizers` lock for the `tokenizers` Rust extension (the Qwen3 companion
`Qwen3-ForcedAligner-0.6B` and `faster-whisper` need it; an empty shell directory would import fine and only fail
at inference time. The Phase 4A Whisper-tiny LID model does **not** use `tokenizers` — it runs through
`sherpa_onnx.SpokenLanguageIdentification`). `sherpa-onnx` itself still requires **no GPU stack**: the Parakeet
path runs on the plain CPU `onnxruntime` wheel already listed above, so the zero-PyTorch / zero-CUDA-toolkit
gate is unaffected.

### Model weights (downloaded on demand, never bundled)

| Model | Registry / repo id | License | Role |
|---|---|---|---|
| Parakeet-TDT-0.6B-v3 (INT8 ONNX) | `csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8` | CC-BY-4.0 | English ASR engine (Phase 2) |
| Qwen3-ASR-1.7B (Q8 ONNX) | `mccma/sherpa-onnx-qwen3-asr-1.7B-q8-2026-12-10` | Apache-2.0 | Chinese / Cantonese / mixed-language ASR engine (Phase 3) |
| Qwen3-ASR-0.6B (INT8 ONNX) | `csukuangfj2/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25` | Apache-2.0 | Lightweight variant of the above for CPU-only machines (Phase 3) |
| Qwen3-ForcedAligner-0.6B (ONNX) | `valoomba/Qwen3-ForcedAligner-0.6B-ONNX` | Apache-2.0 | Word-level timestamps for Qwen3-ASR (hidden companion component, Phase 3) |
| Whisper-tiny (LID) | `csukuangfj/sherpa-onnx-whisper-tiny` | MIT | Language identification for automatic engine routing (hidden companion component, Phase 4A) |
| Silero VAD | `csukuangfj/vad` | MIT | Long-audio segmentation for Parakeet-TDT (hidden companion component, Phase 2). **Phase 4A does not download this component**: LID sampling reuses the `silero_vad_v6.onnx` that ships inside the `faster-whisper` wheel, so the entry is kept for the engines that do reference it |

Notes that matter for redistribution:

- **Weights are downloaded by the user, not redistributed here.** No model file in the table above is placed
  in `resources/`, in the installer, or in the frozen sidecar. `video_workbench/infra/models.py` only records
  the repo id, the per-file sizes and the SHA256 values used to verify a download.
- **CC-BY-4.0 (Parakeet-TDT-0.6B-v3) requires attribution.** If a build ever bundles the weights, the
  NVIDIA attribution line and the license text must ship with it. Today the requirement is satisfied by
  the in-app model downloader linking to the source repo; this entry is the record of that obligation.
- **Community-hosted mirrors are the weak link, not the license.** The Qwen3-1.7B and ForcedAligner repos
  are community uploads (`mccma`, `valoomba`) rather than vendor-published artifacts. The per-file SHA256
  pinning in `models.py` is what protects against a silently replaced upload; the license terms above are
  the upstream Qwen / Whisper / Silero terms those uploads carry, not terms the uploaders can grant.

### Deliberately NOT used

- **llama.cpp / GGUF quantized ASR** — evaluated and discarded in Phase 0 (`docs/decisions-asr-multi-engine.md`
  D7): it pulled a heavier binary surface and did not beat the sherpa-onnx CPU path on the measured RTF budget.
- **PyTorch / `transformers` / vLLM** — excluded outright. Every planned engine runs on ONNX Runtime only, so
  the sidecar does not grow a CUDA-toolkit-sized dependency tree and the zero-GPL / zero-PyTorch gate keeps
  holding.

### Built-in demo media (self-generated, no third-party material)

`video_workbench/resources/demo/` ships two short clips used by the first-launch onboarding closed loop.
**Neither contains any third-party audio, image, font or icon material**, so neither adds an attribution
obligation; they are listed here because they are redistributed media files.

| File | Bytes | Purpose |
|---|---|---|
| `demo_intro.mp4` + `demo_intro.txt` | 288,752 / 1,054 | zh-CN onboarding loop (Import -> Transcribe -> Summarize -> Export) |
| `demo_intro_en.mp4` + `demo_intro_en.txt` | 239,343 / 828 | en-US onboarding loop; the English UI defaults to Parakeet-TDT-v3, which only accepts English and European-language speech, so a Chinese-language clip would transcribe as garbage |

Both clips were generated inside this repository: the video track is solid-background 1280x720 title cards
rendered with Pillow using the system UI font (no font file is bundled or redistributed), the audio track is a
short original walkthrough script spoken by the operating system SAPI5 voice (`Microsoft Zira Desktop` on the
build machine, i.e. a voice already present on Windows rather than something we ship), and both are encoded
with FFmpeg (H.264 / yuv420p + AAC). The narration script and the on-screen text were written for this
repository. Each clip carries its own provenance note in the sibling `.txt` file, and the English clip is kept
below 1.5 MB so it does not measurably grow the installer.

Users may delete either clip; nothing in the application requires them.

---

For questions about third-party licensing, open an issue in the repository.
