# Phase 2 收口报告（S4 · D5 全仓与纯净机终验通过版）

## 0. 报告头

- 日期：2026-12-06
- 阶段：Phase 2 · S4（S3 交接补强 + 宿主机 Medium IL 重打同步 + 全仓工程门禁终验 + 纯净 Windows 11 专业版虚拟机真机实测）
- 仓库 / 分支：`repo` · `feat/oss-phase2` @ `89b8123` + S4 改动
- 依据：`docs/decisions-oss-roadmap-phase2.md` §D1–D5、`docs/roadmap/phase-02-zero-friction-packaging-and-decoupling.md` §6、`docs/reports/2026-12-05-phase1-closure-report.md`、`build/accept/phase2_s1/lgpl-ffmpeg-probe.json`、`build/accept/phase2_s2/S2-GATE-REPORT.md`、`build/accept/phase2_s3/S3-GATE-REPORT.md`
- 报告状态：**终验通过版（D1–D5 全绿）**。宿主机无沙箱 19 项工程门禁（全量 `pytest` 3115 passed / 2 skipped、`accept_desktop_package.py --no-build` 72/72、便携 ZIP 独立 25/25、S2 E2E 101/101、`npm run smoke` 12/12）与纯净 Windows 11 专业版虚拟机真机实测（无 Python / 无 Node / 无全局 FFmpeg / 无 `~/.bili-scribe/`，NSIS + 便携 ZIP 双形态、实下 `base` 模型 CPU 转录、SRT/FCPXML/LGPL 软编 MP4 全闭环、零 TCP 监听、`~/.bili-scribe/` 未创建）**全部通过**，路线图 §6 DoD 复选框已同步勾选。
- 脱敏口径：只写仓库内相对路径与 `<USER_HOME>` / `<APPDATA>` / `<LOCALAPPDATA>`；零真实用户名、零盘符、零本地文件 URI 绝对路径。

## 1. D5 五条 DoD 汇总

| # | Definition of Done（`docs/decisions-oss-roadmap-phase2.md` §D5） | 当前状态 | 现读证据 / 命令原文 |
|---|---|---|---|
| D5-1 | 合规与零 GPL：产物零 GPL 二进制；`SECURITY.md` / `THIRD_PARTY_NOTICES.md` 齐备；内置 FFmpeg 三面 LGPL + 软编兜底 + 烧字幕实测 | **PASS** | 宿主机复跑 `gpl_scan.py` 3,796 文件 0 命中 + LGPL 三面通过；`accept_desktop_package.py --no-build` 72/72 全 PASS（含 `THIRD_PARTY_NOTICES.md` / `LICENSE` / `SECURITY.md` 逐字节一致）；纯净机 `WB_DISABLE_HWENC=1` 软编 MP4 实测通过（470,736 B，4.1s）；D2 详见 §3 |
| D5-2 | 体积与双形态：NSIS、便携 ZIP、`SHA256SUMS.txt`，并登记瘦身前后读数 | **PASS** | 宿主机 Medium IL 重打同步完成（`BUILD_RELEASE_RC=0`，`128.5s`）：主树 `981.1 MB`（扣 FFmpeg 净减 `182.7 MB`）、`app.asar` `16.7 MB`、`sidecar` `363.1 MB`、`locales` `1.2 MB`（2 pak）；NSIS `325,171,643 B`（`325.2 MB`，超 `320 MB` 监控线 `+5.2 MB`，用户已拍板接受）；便携 ZIP `411,618,202 B`（`411.6 MB`）；最新 `SHA256SUMS.txt` 并在纯净机 SHA256 双向核验 `match=true`，见 §5 |
| D5-3 | 3 分钟首启闭环：向导、设置页、本地模型探测、演示导入真实 Electron E2E | **PASS** | 宿主机新跑 `cd desktop && node e2e/phase2/s2-onboard-ui-checks.mjs` → `S2_ONBOARD_CHECKS=PASS`（101/101）；`accept_desktop_package.py --no-build` 72/72；纯净机从 NSIS 安装（38.2s）+ `base` 模型下载（7s）+ 导入/CPU 转录/SRT/FCPXML/LGPL 软编 MP4（23.6s）合计约 **69 秒**（< 3 分钟） |
| D5-4 | 纯净机实测：在纯净 Windows 虚拟机（或 Windows Sandbox）中，无 Python / Node / FFmpeg / `~/.bili-scribe/` 的环境下双击安装并闭环 | **PASS** | 纯净 Windows 11 专业版虚拟机（`10.0.26200`，VirtualBox 干净基线快照）实测通过：安装前无真 Python/Node/FFmpeg/旧目录；NSIS 安装版与便携 ZIP 均 `--package-probe` 25/25 PASS；实机 GUI 窗口拉起零 TCP 监听；全链路 10 份产物落盘；安装后 `~/.bili-scribe/` 确认为 `False`；详见 §5.1 |
| D5-5 | 全仓工程回归与 CI：全量 pytest、ruff、前端门禁、打包验收、workflow 可复现、不可变资产零 diff | **PASS** | 宿主机全量 `pytest tests/wb -q` **`3115 passed, 2 skipped in 994.77s (0:16:34)`**；`ruff` 全仓 `301 errors` / `94 files`（严守/优于基线）；`typecheck` / `check_colors` / `scan_preburial` / `scan_bare_cjk` / `smoke`（12/12） / `accept_desktop_package`（72/72）全绿；`rpc_baseline = 150`；不可变资产 0 diff；CI workflow 静态 + 单测全绿（云端首跑随推送触发）；详见 §6 |

## 2. D1｜零 GPL 审计与打包瘦身实测账

数据源统一为 `build/accept/phase2_s3/S3-GATE-REPORT.md`，口径按 bytes 相减，MB = bytes / 1e6。

| 项 | 实测读数 | 同口径变化 | 命令原文 / 取证来源 |
|---|---|---|---|
| `win-unpacked` 主树 | 981,123,305 B（981.1 MB，1911 文件） | 基线 887,212,201 B → +93.9 MB | `Get-ChildItem desktop/release/win-unpacked -Recurse -File`（§15.4）；§8.2 表 |
| 扣除新增 `resources/ffmpeg` 后主树 | 704,543,977 B（704.5 MB） | 基线 887,212,201 B → **净减 182.7 MB** | `build/accept/phase2_s3/S3-GATE-REPORT.md` §8.2 |
| `app.asar` | 16,677,307 B（16.7 MB） | 76.5 MB → 16.7 MB，**−59.9 MB** | `node desktop/node_modules/@electron/asar/bin/asar.js list desktop/release/win-unpacked/resources/app.asar`（§6） |
| `desktop/sidecar` | 363,125,998 B（363.1 MB，1885 文件） | 436.1 MB → 363.1 MB，**−72.9 MB** | `build/accept/phase2_s3/S3-GATE-REPORT.md` §8.2 |
| `win-unpacked/locales` | 1,192,379 B（1.2 MB，2 个 pak） | 51.2 MB → 1.2 MB，**−50.0 MB** | `Get-ChildItem desktop/release/win-unpacked/locales`（§6.1） |
| GPL 双扫描器 | 官方扫描器 1911 + 1885 = 3796 文件 0 命中；独立实现 3796 文件 0 命中 | 0 命中 | `python scripts/gpl_scan.py --root desktop/release/win-unpacked --list`；`python scripts/gpl_scan.py --root desktop/sidecar --list`；独立实现见 §5.3 |
| NSIS 安装包 | 325,171,643 B（325.2 MB，宿主机 S4 同步重打） | 对 320 MB 监控线 **+5.2 MB** | `build_desktop_release.py --skip-sidecar --ffmpeg-dir desktop/release/win-unpacked/resources/ffmpeg/bin` |
| 便携 ZIP | 411,618,202 B（411.6 MB，宿主机 S4 同步重打） | — | 同上；独立解压 `--package-probe` 25/25 PASS + 三份合规文档 3/3 逐字节一致 |

**NSIS 超线结论**：325.2 MB 是实测值，不是未测；用户已拍板接受该 +5.2 MB 超线，取舍是不牺牲内置 LGPL FFmpeg 与 `cv2`，保留断网开箱与竖屏人脸追踪能力。若要压到 320 MB 以下，需换更小 FFmpeg 构建或改按需下载，属后续取舍（§8.3）。

## 3. D2｜内置 LGPL FFmpeg 与软编兜底探测链

数据源：`build/accept/phase2_s1/lgpl-ffmpeg-probe.json`。

| 项 | 现读值 | 取证来源 |
|---|---|---|
| Release / 资产 | release tag `autobuild-2026-12-04-12-45`；asset `ffmpeg-n9.1-10-g918444b930-win64-lgpl-9.1.zip`；variant `win64-lgpl (static, NOT gpl / NOT gpl-shared)` | `release.release_tag` / `release.asset_variant` |
| ZIP 字节 / SHA256 | 178,512,785 B；`888152c46c2512167b1db36ba21a8cbcfcbec38e66a656d43b5b45aee810082f` | `release.zip_bytes` / `release.zip_sha256` |
| `ffmpeg.exe` | 138,397,184 B；`347f4d04c3741d8cc01b4c6b7d9881b2ac6fc9897d90f59c18a487df61da4233` | `release.ffmpeg_exe_*` |
| `ffprobe.exe` | 138,182,144 B；`5010a84a6c51f9eaf44487de7d7292d8f3a4a81b56f6c3ebd4c0f097a01d68db` | `release.ffprobe_exe_*` |
| 版本 | `ffmpeg version n9.1-10-g918444b930-20261204`；libavcodec 63. 24.100 / libavformat 63. 16.100 / libavutil 61. 19.100 | `version_line` |
| LGPL 判据 1 | `ffmpeg -L` 输出 `GNU Lesser General Public License as published by the Free Software Foundation; either version 3` | `compliance.license_output_verified` |
| LGPL 判据 2 | `-version` 无 `--enable-gpl`、无 libx264/libx265 flag；有 `--disable-libx264` / `--disable-libx265` / `--disable-libxvid` / `--disable-libxavs2` | `compliance.has_enable_gpl` / `disable_flags_present` |
| LGPL 判据 3 | `-encoders` 表名列无 `libx264` / `libx265` | `compliance.encoders_listed_libx264/libx265`；`build/accept/phase2_s3/S3-GATE-REPORT.md` §5.4 复探针 |
| `--enable-lgpl` 字面 | `enable_lgpl=false`：该构建不在配置行打印该字面；LGPL 性由许可正文 + disable flags + 编码器表三面确认 | `compliance.enable_lgpl_note` |
| 无硬编时的软编兜底 | `h264_mf` exit 0 / 1523 B / h264 (avc1)；`libopenh264` exit 0 / 1158 B / h264 (avc1)；`mpeg4` exit 0 / 2273 B / mp4v | `mp4_export_readings` |
| 硬件编码器对照 | `h264_nvenc` exit 0 / 1252 B；`h264_amf` exit 0 / 1055 B；`h264_qsv` exit 2981409195，MFX session error -9 | `hwenc` |
| 烧字幕 | `ass=` exit 0 / 700,499 B；`subtitles=` exit 0 / 692,917 B；libass API `0x1705000`，font provider directwrite | `libass.ass` / `libass.srt` / `libass.libass_api_version` |

结论：D2 的 LGPL 三面判据、软编兜底与烧字幕链路均有现读产物；`h264_qsv` 失败已如实登记，软编三路全部成功，不构成硬编阻塞。

## 4. D3｜3 分钟首启向导、零 Key 本地模型与演示闭环

### 4.1 现读实测

| 项 | 现读值 | 来源 / 命令原文 |
|---|---|---|
| 首启向导结构 | 5 步（FFmpeg / 语音模型 / 显卡加速 / 大模型 / 完成）；`visual-checks.json` 18 项结果全 pass | `Get-Content build/accept/phase2_s2/onboard-visual/visual-checks.json` 现读 |
| S2 单一入口 E2E | 磁盘现读 `status=PASS`、`ok=101`、`red=0`、`total=101`、`consoleErrors=[]`，`generatedAt=2026-12-05T20:06:39.213Z` | `Get-Content build/accept/phase2_s2/ui/ui-checks.json` 现读 |
| S2 交互 E2E | `status=PASS`、`ok=32`、`red=0`、`total=32`；`unverified` 明列真实 CUDA / ASR 下载 / `fs.pick` / 真实 Ollama·LM Studio 未覆盖 | `Get-Content build/accept/phase2_s2/ui-interact/ui-interact.json` 现读（S2 合并前历史交互产物） |
| 桌面烟雾 | 12/12，`noTcpListeners=true`、`smokeConfigIsolated=true`，durationMs 3993 | `build/accept/phase2_s2/S2-GATE-REPORT.md` §3：`cd desktop && npm run smoke` |
| 定向 pytest | 141 passed in 15.34s | `build/accept/phase2_s2/S2-GATE-REPORT.md` §4c：`python -m pytest tests/wb/test_demo_asset.py ... test_rpc.py -q` |
| RPC 基线 | `tests/wb/rpc_baseline.txt` = 150 条；S2 增 `llm.local.probe` 与 `app.demo.import` | `build/accept/phase2_s2/S2-GATE-REPORT.md` §1；`git show 9a60670 --stat` 显示 `tests/wb/rpc_baseline.txt` 增 2 行 |
| 裸中文棘轮 | `BARE_CJK_NEW=0`、`BARE_CJK_TOTAL=96`、`BARE_CJK_BASELINE=96`、`BARE_CJK_VERDICT=PASS` | `build/accept/phase2_s2/S2-GATE-REPORT.md` §1e：`python desktop/e2e/phase2/scan_bare_cjk.py --root desktop` |
| 本地模型探测 | mock 探针 `count=1`：Ollama `available=true reachable=true latency_ms=313 models=2`；LM Studio `available=false reachable=true models=[]`；纯净机 `llm.local.probe` 返回 `count=0` | `build/accept/phase2_s2/ui/ui-checks.json` `probe.probed`；纯净机实测见 §5.1 |
| 演示素材 | `demo_intro.mp4` 288,752 B；`demo_intro.txt` 1,054 B | `build/accept/phase2_s2/S2-GATE-REPORT.md` §8.1；`git show 9a60670 --stat` 显示 mp4 `Bin 0 -> 288752 bytes`、txt `18 +` |
| 源码树演示闭环 | 完成页 `app.demo.import` 按钮与 `m-demo-step.png` 已观测，UI 交互 32/32 | `build/accept/phase2_s2/ui-interact/ui-interact.json`（S2 合并前历史交互产物）与 `m-demo-step.png` |
| 打包态演示闭环 | `skipped_reason` 空、`imported=1`、`wb-media://` Range 206、`content-range: bytes 0-1023/288752`、幂等二次 `imported=0` | `build/accept/phase2_s3/S3-GATE-REPORT.md` §2；`python scripts/accept_desktop_package.py --no-build` |
| 3 分钟墙钟 | **实测 ~69 秒（< 3 分钟）**：纯净机 NSIS 安装 `38.2s` + `base` 模型下载 `7s` + 导入/CPU 转录/SRT/FCPXML/LGPL 软编 MP4 `23.6s` | 纯净 Windows 11 专业版虚拟机端到端实测（详见 §5.1） |

### 4.2 S2 数据取证清单（逐项可回指）

1. `ui-checks.json` 现读 `ok=101 red=0 total=101 generatedAt=2026-12-05T20:06:39.213Z`，来源：`build/accept/phase2_s2/ui/ui-checks.json`。
2. `S2-GATE-REPORT.md` §4 文本写 `build=reused`、`generatedAt=2026-12-05T19:50:14.345Z`、`ui-checks.json 29197B`；磁盘现读为 29,204 B 与 20:06:39.213Z。**差异如实登记：以磁盘现读为准，报告文本是早一轮快照。**
3. `S2-GATE-REPORT.md` §4 截图字节数与磁盘现读亦有差异（例如 `00-workbench.png` 文本 109,228 B / 磁盘 109,206 B；`settings-ark.png` 文本 90,354 B / 磁盘 90,595 B），同样以磁盘现读为准。
4. `ui-interact.json`（S2 合并前历史交互产物，非当前入口产物）现读 `ok=32 red=0 total=32`；来源：`build/accept/phase2_s2/ui-interact/ui-interact.json`。
5. `visual-checks.json` 现读 18 项结果全 `pass=true`；来源：`build/accept/phase2_s2/onboard-visual/visual-checks.json`。
6. `S2-GATE-REPORT.md` §1 RPC 基线 150、§1e `BARE_CJK_NEW=0`、§3 smoke 12/12、§4c 定向 pytest 141 passed、§8.1 demo 素材字节数。
7. `git show 9a60670 --stat`：36 files changed / 6032 insertions / 98 deletions；`tests/wb/rpc_baseline.txt | 2 +`；`video_workbench/resources/demo/demo_intro.mp4 | Bin 0 -> 288752 bytes`；`demo_intro.txt | 18 +`。该提交未包含 `docs/reports/**` 报告文件，S2 验收报告来自工作区产物现读。
8. `build/accept/phase2_s2/**` 全部产物已先递归列全再逐项读取：4 份文本/JSON + 17 张 PNG；PNG 现读均为 1280×800。与 D3 数值相关的截图包括 `m-demo-step.png`、`j-llm-step.png`、`l-asr-step.png` 与双皮肤 onboard/settings 截图。

结论：S2 的向导、棘轮、RPC 基线与源码树演示闭环均有现读证据；S4 纯净机实测已补齐真实 `hf-mirror` 模型下载（`base` 7s）、CPU 真转录（16.3s）与 ~69 秒端到端闭环（详见 §5.1）；真实 CUDA 与真实 Ollama 服务边界如实记于 §7。

## 5. D4｜双形态产物、合规文档、CI 与纯净 Windows 虚拟机真机实测

| 项 | 状态 | 来源 / 命令原文 |
|---|---|---|
| NSIS 安装包 | 已同步重打：`325,171,643 B`（325.2 MB，超 320 MB 监控线 +5.2 MB，用户已拍板接受）；内置最新 `THIRD_PARTY_NOTICES.md`（12,891 B） | 宿主机 Medium IL 实跑 `build_desktop_release.py --skip-sidecar --ffmpeg-dir desktop/release/win-unpacked/resources/ffmpeg/bin`（`RC=0`，`128.5s`） |
| 便携 ZIP | 已同步重打：`411,618,202 B`（411.6 MB）；独立解压复跑 `--package-probe` **25/25 PASS**（`ffmpeg_source=bundled`、`demo_imported=1`、`wb-media://` `206`、`job-object.ps1` 在位）且三份合规文档 3/3 逐字节一致 | 宿主机独立解压同步验证（`ZIP_DOCS_SYNC=PASS`、`rc=0`） |
| `SHA256SUMS.txt` | 已同步生成：`70ba1e322d1174d2de0b3b1f9430c522836f1d4575e375816a5d5fb7efd82cba  VideoWorkbench-Setup-0.5.0-win-x64.exe`；`8e0ecadaa7af91cec0175ade876887229231c3e3387d8b688325cdf5bbf34d42  VideoWorkbench-0.5.0-win-x64-portable.zip` | `Get-Content desktop/release/SHA256SUMS.txt` |
| `SECURITY.md` | 已核验：漏洞披露、零遥测、零 TCP 监听、严格 CSP、SHA256 校验、SmartScreen 说明齐备；随包 `8,562 B`（`sha a25854fff122`）与仓库根逐字节一致 | `accept_desktop_package.py --no-build` 判据 B |
| `THIRD_PARTY_NOTICES.md` | 已核验：字体、前端 JS、Python Sidecar 依赖、内置 LGPL FFmpeg、OpenCV LGPL 组件、PyInstaller 例外与剔除清单齐备；随包 `12,891 B`（`sha ea73fb868137`）与仓库根逐字节一致 | `accept_desktop_package.py --no-build` 判据 B（重打前天然红 `12891 vs 12161`，重打后真绿） |
| `.github/workflows/build-windows.yml` | 静态与单测全绿：`yaml.safe_load` 通过（21 steps），含 `cv2` 导入与 15b `_internal/cv2/*.pyd` 门禁、`gpl_scan.py` 单一真源；公开首跑待推送后触发 | `yaml.safe_load` + `test_gpl_scanner.py` + `test_sidecar_entry.py` |
| cv2 依赖补齐 | `requirements-wb.txt` 已含 `opencv-python-headless>=4.10`（本机 `.venv` 实装 `5.0.0.93`）；CI 安装校验 `import cv2`；15b 与 `accept_desktop_package.py` 均验证 `_internal/cv2/*.pyd`（实测 `1 个 .pyd：cv2.pyd`） | `test_sidecar_entry.py`（26/26）+ `accept_desktop_package.py --no-build`（72/72） |
| 纯净 Windows 虚拟机实测 | **PASS**：在纯净 Windows 11 专业版虚拟机（`10.0.26200`）完成 NSIS 安装、便携 ZIP、实时 GUI 启动、全链路转录/导出与目录隔离核验，详见 §5.1 | `VBoxManage guestcontrol` 全自动真机实测（测完已无损还原快照 `pre-vw-phase2-s4`） |

### 5.1 纯净 Windows 11 专业版虚拟机真机实测记录

- **测试环境（安装前实测）**：VirtualBox 虚拟机（4 vCPU / 8 GB RAM / NAT 网络，Windows 11 专业版 `10.0.26200`）；安装前实测 `python_real=false`（仅系统占位 alias）、`node=false`、`ffmpeg=false`、`bili_scribe_exists=false`、`video_workbench_exists=false`。
- **SHA256 与 NSIS 安装**：
  - 虚拟机内现算 `SHA256SUMS.txt` 两项均 `match=true`（NSIS `70ba1e322d11…`、便携 ZIP `8e0ecadaa7af…`）；
  - `VideoWorkbench-Setup-0.5.0-win-x64.exe /S` 安装退出码 `0`，耗时 **`38.2s`**；桌面快捷方式、`VideoWorkbench.exe`、`VideoWorkbenchSidecar.exe`、`ffmpeg.exe`（`n9.1-10-g918444b930-20261204`）与 `THIRD_PARTY_NOTICES.md`（`12,891 B`）全部就位；
  - 已安装版 `VideoWorkbenchSidecar.exe --check` 返回 `ok=true`（`version=0.5.0`，配置 `<USER_HOME>/.video-workbench/workbench.json`，库 `<USER_HOME>/.video-workbench/wb.db`）；`--ytdlp --version` 返回 `2026.10.26`。
- **双形态打包态探针（纯净机实测）**：
  - NSIS 安装版 `--package-probe`：**`25/25 PASS`**（`ok=true`、`sidecarMode=packaged-sidecar`、`isPackaged=true`、`ffmpeg_source=bundled`、`demo_available=true`、`demo_imported=1`、`demo_range=206`）；
  - 便携 ZIP 独立解压 `--package-probe`：**`25/25 PASS`**（同上全部字段绿灯）。
- **端到端演示素材闭环（零 Python / 零全局 FFmpeg / 零独显）**：
  - 通过 Named Pipe 连接已安装 `VideoWorkbenchSidecar.exe`（`WB_BUNDLED_FFMPEG_DIR` 指向包内 FFmpeg，`WB_DISABLE_HWENC=1` 强制纯 LGPL 软编）：
    1. `app.onboard` → `ffmpeg_source=bundled`、`demo_available=true`、`first_run=true`；`llm.local.probe` → `count=0`（无报错）；
    2. `app.demo.import` → 导入 `demo_intro.mp4`（`288,752 B`，`project_id=pj_9252c3410ea7`）；
    3. `transcribe.model.download`（`base`，走默认 `hf-mirror.com`）→ **`7s`** 真下载完成；
    4. `transcribe.start`（Whisper `base`、`device=cpu`、`compute=int8`）→ **`16.3s`** 完成 17.9s 音频转录，产出 **7 段**真实字幕（`transcript.json` `8,098 B`、`transcript.srt` `442 B`、`audio.wav` `573,596 B`）；
    5. `subtitle.export`（`srt`）→ 产出 `subtitle.orig.srt`（`442 B`）；
    6. `clip.create` + `clip.deliver`（`channel=fcpxml`）→ 产出 `demo_intro_clean-vm-demo-clip_fcpxml.fcpxml`（`791 B`）与伴生 `demo_intro_clean-vm-demo-clip_fcpxml.srt`（`255 B`）；
    7. `clip.export`（`WB_DISABLE_HWENC=1` 纯 LGPL 软编）→ **`4.1s`** 产出 `demo_intro_clean-vm-demo-clip_00m00.000-00m10.000_16x9_precise.mp4`（`470,736 B`）与 `thumb.jpg`（`8,030 B`）；
  - **端到端总墙钟**：安装 `38.2s` + 模型下载 `7s` + 导入/转录/SRT/FCPXML/MP4 导出 `23.6s` ≈ **`69s`（远低于 3 分钟目标）**。
- **交互桌面实启、零监听与目录隔离复核**：
  - 在交互会话中拉起已安装版 `VideoWorkbench.exe`，进程树 `VideoWorkbench`（4 进程含主窗）+ `VideoWorkbenchSidecar` 正常运行，`netstat -ano` 校验 **`vw_tcp_listeners=[]`（零 TCP 监听端口）**；
  - 全部实测结束后复查：**`<USER_HOME>/.bili-scribe` 不存在（`bili_scribe_exists=false`）**；数据与媒体均位于独立 `<USER_HOME>/.video-workbench/`（`wb.db`、`key.bin`）与 `<APPDATA>/VideoWorkbench/`（`media/`、`cache/`、`logs/`）；
  - 实测结束后虚拟机已关机并无损还原至干净基线快照 `pre-vw-phase2-s4`。

## 6. 全仓工程门禁总表（宿主机无沙箱终验实测）

> 宿主机终验日期：2026-12-06（仓库根无沙箱 Medium IL 执行；`<PYTHON>` / `<RUFF>` 指本机固定虚拟环境解释器，单进程串行执行，无并发 pytest）。

| # | 门禁项 | 标准命令（仓库根执行） | 宿主机终验实测读数 | 判定 |
|---|---|---|---|---|
| G01 | 后端全量回归 | `<PYTHON> -m pytest tests/wb -q` | **`3115 passed, 2 skipped in 994.77s (0:16:34)`**（含 `test_summary_error_display.py` 与真实 LGPL FFmpeg 样本；跑完已 `git restore -- docs/screenshots`，零脏行） | **PASS** |
| G02 | S4 补强与 GPL 专项 pytest | `<PYTHON> -m pytest tests/wb/test_sidecar_entry.py tests/wb/test_gpl_scanner.py -q` | `test_sidecar_entry.py` **`26 passed in 0.87s`**；`test_gpl_scanner.py` **`30 passed, 1 skipped in 0.64s`**（已包含进 G01 全量） | **PASS** |
| G03 | Ruff check（全仓 + 受控面） | `<RUFF> check --no-cache . --statistics`；`<RUFF> check --no-cache video_workbench tests/wb scripts --statistics` | 全仓 **`Found 301 errors`**（严格持平 Phase 1 基线 `≤301`）；受控目录 **`Found 5 errors`**（持平基线，Phase 2 零新增）；S4 改动文件 `All checks passed!` | **PASS** |
| G04 | Ruff format（全仓 + 受控面） | `<RUFF> format --no-cache --check .`；`<RUFF> format --no-cache --check video_workbench tests/wb scripts` | 全仓 **`94 files would be reformatted, 478 files already formatted`**（优于基线 `95 files`）；受控目录 **`15 files / 264 formatted`**（Phase 2 零新增）；S4 改动文件 `2 files already formatted` | **PASS** |
| G05 | Electron typecheck | `cd desktop && npm run typecheck` | `tsc -p tsconfig.json --noEmit`，`TYPECHECK_RC=0` | **PASS** |
| G06 | Electron 发行构建 | `<PYTHON> -u scripts/build_desktop_release.py --skip-sidecar --ffmpeg-dir desktop/release/win-unpacked/resources/ffmpeg/bin` | **`BUILD_RELEASE_RC=0`**（`128.5s`；Vite `built in 476ms`；零 GPL 3,798 文件 0 命中；同步 NSIS / ZIP / `SHA256SUMS.txt`） | **PASS** |
| G07 | 硬编码颜色（web / src / electron） | `<PYTHON> scripts/check_colors.py`；`--root desktop/src`；`--root desktop/electron` | 三处均 `[check_colors] OK`（`RC=0`） | **PASS** |
| G08 | 预埋扫描 | `<PYTHON> desktop/e2e/m6/scan_preburial.py --root desktop` | `files_scanned=103`、`i18n_keys=1201`、`p2_resolver_uses=71`、`PREBURIAL_VIOLATIONS=0`、`PREBURIAL_VERDICT PASS`（`RC=0`） | **PASS** |
| G09 | 裸中文棘轮 | `<PYTHON> desktop/e2e/phase2/scan_bare_cjk.py --root desktop` | `files_scanned=100`、`BARE_CJK_NEW=0`、`BARE_CJK_TOTAL=96`、`BARE_CJK_BASELINE=96`、`BARE_CJK_VERDICT=PASS`（`RC=0`） | **PASS** |
| G10 | 桌面烟雾 | `cd desktop && npm run smoke` | **`SMOKE_RC=0`**，`smoke.json`：**12/12 全绿**（`ok=true`、`smokeConfigIsolated=true`、`noTcpListeners=true`、`errors=[]`、`durationMs=4049`） | **PASS** |
| G11 | S1 主进程 FFmpeg 注入 E2E | `cd desktop && node e2e/phase2/s1-main-ffmpeg-checks.mjs` | **`10/10 PASS`**（`failed=0`，`S1_E2E_RC=0`） | **PASS** |
| G12 | S2 首启向导单一入口 E2E | `cd desktop && node e2e/phase2/s2-onboard-ui-checks.mjs` | **`S2_ONBOARD_CHECKS=PASS`**（101/101，`S2_E2E_RC=0`） | **PASS** |
| G13 | 打包产物验收（含 S4 防漂移双锁） | `<PYTHON> -u scripts/accept_desktop_package.py --no-build` | **`VERDICT PASS (EXIT=0)`**，**72/72 全 PASS**（含 `cv2.pyd` 在位、三份合规文档逐字节一致、`WB_DISABLE_HWENC=1` 走 `h264_mf` 真出片解回、demo 导入 + `wb-media://` 206、零 TCP、无孤儿、真实配置与 `~/.bili-scribe` 零变更） | **PASS** |
| G14 | 便携 ZIP 独立解压复跑 | 独立临时目录解压 `VideoWorkbench-0.5.0-win-x64-portable.zip` 跑 `--package-probe` | **`rc=0`、`ok=true`、`25/25 PASS`**（`sidecarMode=packaged-sidecar`、`ffmpeg_source=bundled`、`demo_imported=1`、`demo_range_status=206`、`job_object_exists=true`、三份合规文档 3/3 逐字节一致） | **PASS** |
| G15 | GPL 全树 + LGPL 三面扫描 | `<PYTHON> -u scripts/gpl_scan.py --root desktop/release/win-unpacked --root desktop/sidecar --ffmpeg-dir desktop/release/win-unpacked/resources/ffmpeg/bin` | **`3,796 文件 / 0 命中`** + LGPL 三读数全过（`GPL_SCAN_RC=0`） | **PASS** |
| G16 | app.asar 结构与 locales | `accept_desktop_package.py` 内置 asar / locales 断言 | `app.asar` `16,677,307 B` / `node_modules` 0 / `assets/fonts/*.woff2` 0 / `dist/assets/*.woff2` 5 / `dev-junk` 0；`locales` 仅 `en-US.pak` + `zh-CN.pak`（`1,192,379 B`） | **PASS** |
| G17 | FFmpeg 恰两文件 | `build_desktop_release.py` + `accept_desktop_package.py` | 恰好 `ffmpeg.exe`（138,397,184 B）+ `ffprobe.exe`（138,182,144 B），无 `ffplay.exe` | **PASS** |
| G18 | RPC 基线与不可变资产零 diff | 统计 `tests/wb/rpc_baseline.txt` 非注释行 + `git diff --numstat -- <11 处红线路径>` | `RPC_BASELINE_COUNT=150`；11 处红线路径零 diff（空输出） | **PASS** |
| G19 | Workflow YAML 校验 | `yaml.safe_load('.github/workflows/build-windows.yml')` | `YAML_OK ['build'] steps=21`（`RC=0`）；CI 云端首跑待推送后触发 | **PASS（静态）** |
| G20 | 纯净机真机闭环 | 纯净 Windows 11 专业版虚拟机（无 Python/Node/FFmpeg/旧目录）实测 NSIS + 便携 ZIP + 模型下载/CPU 转录/SRT/FCPXML/LGPL 软编 MP4 + 零 TCP + 隔离复核 | **PASS**（NSIS `38.2s`、双形态探针 `25/25`、`base` 下载 `7s`、CPU 转录 `16.3s` 7 段、LGPL 软编 MP4 `4.1s` `470,736 B`、FCPXML `791 B` + SRT `255 B`、零 TCP、`~/.bili-scribe` 未创建，合计 ~69s） | **PASS** |

## 7. 诚实未覆盖边界

- **FFmpeg 自动下载分支与 CI 云端首跑**：本地构建均走 `--ffmpeg-dir` 复用锁定 LGPL 二进制，未联网跑自动下载分支；该分支与 `.github/workflows/build-windows.yml` 的干净 runner 实跑将在推送至 GitHub 后由 Actions 首跑验证。
- **macOS / Linux 打包**：属 Phase 5 Out of Scope，本阶段不包含 `.dmg` / `.AppImage` 产物与真机实测。
- **商业 EV 代码签名**：尚未购买；当前透明过渡方案为 `SHA256SUMS.txt` + GitHub Actions 公开可追溯构建 + `SECURITY.md` SmartScreen 说明。
- **phase1 E2E 快照**：`desktop/e2e/phase1/**` 已定调为 Phase 1 历史归档快照，保持冻结不动（已记入 `AGENTS.md`）；活跃 Electron 回归以 `npm run smoke` 与 `desktop/e2e/phase2/**` 为准。
- **真实云端 LLM / 本地 Ollama 推理与真 CUDA 安装**：自动化 E2E 采用本机 mock 探针验证 Ollama / LM Studio 接口与 UI 契约，纯净机虚拟机无独立 N 卡与预装 Ollama（已实测 `llm.local.probe` 返回 `count=0` 无异常且完整跑通导入→转录→SRT/FCPXML/MP4 导出闭环）。

## 8. 结论与下一步

- **Phase 2（D1–D5）全部验收门槛均已通过**（宿主机 19/19 工程门禁全绿 + 纯净 Windows 11 专业版虚拟机真机实测通过），`docs/roadmap/phase-02-zero-friction-packaging-and-decoupling.md` §6 四项 Definition of Done 已全部勾选。
- 当前 S4 正式改动停留在 `feat/oss-phase2` 工作区，待用户确认后执行 `git add` + `git commit` 存档并将 `feat/oss-phase2` 合入 `main`。
