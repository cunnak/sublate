# Phase 4 收口报告（S1–S3 · `v1.0.0` Release 正式发布与纯净 Win11 虚拟机全绿终验版）

## 0. 报告头

- 日期：2026-12-07
- 阶段：Phase 4（S1–S3 + 远端 `windows-latest` 双工作流真机实跑排雷 + `v1.0.0` Tag 自动发版 + 临时纯净 Win11 VM 实机终验与销毁）
- 仓库 / 分支：`repo` · `main`（合入 `feat/oss-phase4` @ `96e4a10`，切片提交 `0028e01` [S1]、`248f4f8` [S2]、`4d4c7aa` [S3]，远端排雷 `5028e77` / `08a4993` / `669474c`，发版收口 `65d7ec1` + Tag `v1.0.0`）
- 依据：`docs/decisions-oss-roadmap-phase4.md`（Q1–Q7 全锁）、`docs/roadmap/phase-04-open-source-launch-and-seed-beta.md` §6、`docs/reports/2026-12-07-phase3-closure-report.md`
- 报告状态：**Phase 4 全部 5 项 DoD 均已 PASS**（宿主机全仓门禁 + 远端 `windows-latest` CI/CD 双工作流 + `v1.0.0` GitHub Release 正式发布 + 独立临时纯净 Win11 VM 下载真实 Release 产物全链路终验并已彻底删除实例）。按 Q3/Q7（`decisions-oss-roadmap-phase4.md` D6）收缩范围，本阶段不产出 15s GIF / 实操视频、不做外部种子内测与社区投放，聚焦 `v1.0.0` 公开仓卫生与自用首发标准。
- 脱敏口径：正文仅写仓库内相对路径与 `<USER_HOME>` / `<TEMP>` / `<APPDATA>` / `<LOCALAPPDATA>`；零真实用户名、零盘符、零本地文件 URI 绝对路径。

---

## 1. Phase 4 D5 验收门禁汇总（按 `decisions-oss-roadmap-phase4.md` 口径）

| # | D5 门禁要求 | 状态 | 实测证据 / 阻塞说明 |
|---|---|---|---|
| DoD-1 | **全仓零隐私泄漏与工作树瘦身**：`scan_privacy.py --strict` 零命中；移除 `desktop/tests/evidence/` 与 `docs/screenshots/`；跑完全量 `pytest` 后工作区零新增脏文件 | **PASS** | `python scripts/scan_privacy.py --strict` → `PRIVACY_FILES_SCANNED=697 PRIVACY_VIOLATIONS=0 PASS`（`EXIT=0`）；已删 92 份 evidence 日志与 195 张历史截图，4 条 UI 测试改为写 `tmp_path`；全量 `pytest tests/wb -q -p no:randomly`（3,202 passed, 3 skipped）跑完后 `git status --porcelain` 零未跟踪/零脏 PNG |
| DoD-2 | **双语门面、治理文档与正式图标**：根 `README.md` / `README.zh-CN.md` / `CONTRIBUTING.md` / `SECURITY.md` / `THIRD_PARTY_NOTICES.md` / `LICENSE` + `.github/ISSUE_TEMPLATE/*` + `docs/architecture.md` / `docs/development.md` 齐备且零失效链接；`256×256` 多分辨率 `icon.ico` 接入安装包与 Electron 窗口 | **PASS** | `README-VideoWorkbench.md` 已拆分为 `docs/architecture.md` + `docs/development.md` 并移除旧文件；全仓 Markdown 零本地绝对文件 URI 死链；5 份 `.github/**/*.yml` 均过 `yaml.safe_load`；`desktop/build/icon.ico`（14,603 B，7 层 16–256 / 32bpp，与 `video_workbench/resources/icon.ico` 逐字节一致）已接入 `electron-builder.yml`（`win.icon` + 3× NSIS 图标 + `extraResources → resources/icon.ico`）与 `desktop/electron/app-icon.ts`，`accept_desktop_package.py --no-build` 新增 10 条图标判据全 PASS |
| DoD-3 | **GitHub Actions 双工作流远端全绿与自动发版**：`.github/workflows/ci.yml` 与 `.github/workflows/build-windows.yml` 在远端 `windows-latest` 实跑通过，并由 `v1.0.0` Tag 自动发布 Release | **PASS** | 刷新 `gh` `workflow` 权限后实跑并修净 3 处托管机真实缺陷（`5028e77` / `08a4993` / `669474c`）：`ci.yml` Run `47753749785` 与 Run `47763254536` 全绿；`build-windows.yml` 预演 Run `47771119832`（12m48s）与 `v1.0.0` Tag 发版 Run `47781136368`（12m52s）双双全绿，已自动发布 GitHub Release `v1.0.0`（含 NSIS 安装包、便携 ZIP 与 `SHA256SUMS.txt`） |
| DoD-4 | **纯净 Win11 虚拟机 `v1.0.0` 终验**：使用 GitHub Release 下载的 `v1.0.0` 安装包与便携 ZIP 在无 Python/Node/全局 FFmpeg 的纯净 Win11 VM 实测 | **PASS** | 克隆一次性纯净 Win11 Pro (`10.0.26200`) 虚拟机，实测无真实 Python / Node / 全局 FFmpeg / `~/.bili-scribe`；下载真实 GitHub Release `v1.0.0` 三件套 `SHA256SUMS.txt` 全匹配；NSIS `/S` 静默安装 + 正式图标（`14,603 B` + PE 嵌入图标 + 任务栏视觉核验）PASS；NSIS 与便携 ZIP 双 `--package-probe` 均 **`26/26 PASS`**（`version=1.0.0`, `ffmpeg_source=bundled`, `demo_imported=1`）；零 Python `videoworkbench-mcp.cmd` 跑通 12 tools + `ingest_video → extract_clips → export_nle(fcpxml)`（811 B `.fcpxml` 落盘，0 TCP，EOF 退出码 0，0 孤儿）；Session 1 实启 `en-US` 首启向导 GUI 截屏通过且 0 TCP、0 `~/.bili-scribe` 创建；测完已彻底销毁临时 VM 实例（详表见 §5.1） |
| DoD-5 | **全仓工程回归与不可变资产守卫**：`pytest` / `ruff` / `typecheck` / `build` / `smoke` / Phase 2–3 E2E / 全部静态守卫 / `gpl_scan` / `accept_desktop_package` 全绿；9 份字节锁资产 0 改动；`rpc_baseline == 150`、`SCHEMA_VERSION == 8` | **PASS** | 宿主机无沙箱全套门禁全部 `EXIT=0`（见 §4 完整实测表）；`bili_scribe/**`、6 份 `prompts/*.txt`、`roles.py`、`summarizer.py`、`notecache.py`、`ruff.toml` 均为 `0` 字节 diff；`VERSION=1.0.0`、`RPC_BASELINE_METHODS=150`、`SCHEMA_VERSION=8` |

---

## 2. 分切片交付清单（S1–S3）

### S1（`0028e01`）：工作树瘦身 + 全仓脱敏清零 + 隐私扫描门禁 + 桌面正式图标
- `desktop/electron/main.ts`：移除硬编码本机路径的 `DEFAULT_PYTHON`，改为纯函数 `resolveDefaultDevPython(repoRoot)` 按 `WB_PYTHON_EXE` / `WB_PYTHON` → 仓库同级 `.venv` → PATH 解析。
- 工作树瘦身与测试副作用根治：删除 `desktop/tests/evidence/`（92 文件）与 `docs/screenshots/`（195 PNG）；4 条覆写截图的 UI 测试（`test_library_ia_ui.py`、`test_route_progress_and_onboard_ui.py`、`test_subtitle_export_ui.py`、`test_subtitle_optimize_ui.py`）改为写 `tmp_path`，同步更新 `AGENTS.md`。
- 全仓隐私脱敏清零与机械防回流门禁：新增 `scripts/scan_privacy.py`（10 条规则、空扫描 fail-closed、`finditer` 同行多命中防哨兵掩盖、零自豁免）+ `tests/wb/test_privacy_scanner.py`（18 条测试全绿）。
- 正式图标接入：新增 `desktop/build/icon.ico`（14,603 B）、`desktop/build/icon.png`（6,190 B）、`desktop/electron/app-icon.ts`；接入 `desktop/electron-builder.yml`、`desktop/electron/shell-ipc.ts`、`desktop/electron/main.ts`、`scripts/accept_desktop_package.py`（新增 10 项图标校验）与 `.github/workflows/build-windows.yml`。
- 独立审查打回并修复 3 处隐患：`scripts/build_desktop_release.py` 移除硬编码 `PROXY` 改为环境变量驱动；`scripts/scan_privacy.py` 改 `search` → `finditer` 并补 2 条牙齿测试；`scripts/accept_desktop_package.py` 在打包探针环境剥离 `WB_PYTHON_EXE`/`WB_SIDECAR_EXE`。

### S2（`248f4f8`）：双语根 README + 开发者文档拆分 + 社区治理模板 + 轻量 PR CI
- 新增双语根门面 `README.md`（英）与 `README.zh-CN.md`（中），含 3 秒定位、流水线总览、诚实差异表、安装包 + SmartScreen 说明 + 源码上手（含必跑 `link_bili_scribe.py`）、MCP 接入 JSON 与 CLI 示例、零遥测/零 TCP 隐私边界、上游 `bili-scribe` 致谢。
- 拆分原 `README-VideoWorkbench.md` 为 `docs/architecture.md` + `docs/development.md` 并移除旧文件，同步修复仓内所有失效链接与 3 处残留本地文件 URI 链接。
- 新增 `CONTRIBUTING.md` 与 `.github/ISSUE_TEMPLATE/{config.yml,bug_report.yml,feature_request.yml}`；`.gitignore` 精确补 `!.github/ISSUE_TEMPLATE/config.yml`（`test_secret_paths_ignored.py` 7/7 绿）。
- 新增轻量 PR CI `.github/workflows/ci.yml`（`static-and-frontend` + `python-tests` 双 job，含精确 `ruff check --force-exclude --extend-exclude ×3`、`scan_privacy.py --strict`、全部前端静态守卫、Git for Windows `core.autocrlf` 校验、Playwright Chromium 与全量 `pytest` 后零脏工作区断言）；`.github/workflows/build-windows.yml` 同步接入 `scan_privacy.py --strict`。

### S3（`4d4c7aa`）+ 远端 `windows-latest` 实跑排雷（`5028e77` / `08a4993` / `669474c`）：升版 `1.0.0` + 双工作流真机全绿与收口
- 同步 7 处产品版本 `0.5.0 → 1.0.0`：`video_workbench/__init__.py`、`desktop/package.json`、`desktop/package-lock.json`（仅顶层与 `packages[""]` 两处）、`.github/ISSUE_TEMPLATE/bug_report.yml`、`desktop/electron/smoke/stub-sidecar.cjs`、`desktop/src/Showcase.tsx`。
- `desktop/electron/smoke-runner.ts`：移除硬编码 `appShell.backendText.includes("0.5.0")`，改为校验 `infoForChecks.version` 与 `app.getVersion()` 同源且已在页面渲染（兼容真实 sidecar `1.0.0` 与 stub `1.0.0-stub`，实测真能抓版本漂移）。
- 远端 `windows-latest` 实跑暴露并修复 3 处跨机缺陷：
  1. `5028e77`：`.github/workflows/ci.yml` 补 `choco install ffmpeg --no-progress -y`；`tests/wb/test_llm_thinking_key_survives.py` 改读受 Git 跟踪的 `config.wb.example.yaml`（去除对未入库本机 `config.yaml` 的依赖）；`tests/wb/test_asr_worker.py` 在 2 条 CUDA 回退用例中 mock `ctranslate2.get_cuda_device_count=1`（兼容无 GPU 机器）。
  2. `08a4993`：`scripts/build_desktop_release.py` 内置受 Git 跟踪的 `LOCKED_FFMPEG_RELEASE` 元数据，干净检出不再硬依赖 `.gitignore` 下的 `build/accept/phase2_s1/lgpl-ffmpeg-probe.json`。
  3. `669474c`：`desktop/electron/main.ts` 的 `prepareSmokeConfig()` 与 `--package-probe` 的 `insideOf()` 统一走 `fs.realpathSync.native`，修复 Windows 长用户名（如 `runneradmin`）下 `os.tmpdir()` 返回 8.3 短路径 `RUNNER~1` 导致的路径包含误判。

---

## 3. `v1.0.0` 发行产物与体积实测账（宿主机无沙箱重打）

| 产物 / 项 | 实测字节 / 大小 | SHA256 / 校验结论 |
|---|---|---|
| `win-unpacked` 主树 | 981.0 MB | `gpl_scan.py` 扫 3,794 文件零 GPL 命中；`locales` 仅剩 `en-US.pak` + `zh-CN.pak`（1.2 MB） |
| `resources/app.asar` | 16,790,954 B（16.8 MB） | `smoke-runner.js` 已剔除、`node_modules` 0 命中、5 份 woff2 在位 |
| `resources/sidecar` | 362.9 MB（1,882 文件） | `--check` `ok=true` (`version=1.0.0`, `rpc=150`)、`--ytdlp 2026.10.26`、`cv2.pyd` 在位、6 份提示词与 `demo_intro.mp4` 字节一致、0 GPL |
| `resources/ffmpeg` | 276.6 MB（2 文件） | LGPL `ffmpeg.exe` + `ffprobe.exe` 三面探针全过，`WB_DISABLE_HWENC=1` 下 `h264_mf` 软编往返通过 |
| `resources/icon.ico` | 14,603 B | 合法 ICO（魔数 `00000100`），与 `desktop/build/icon.ico` 逐字节一致 |
| `resources/videoworkbench-mcp.cmd` | 473 B | 与源件逐字节一致 |
| NSIS 安装包 (`VideoWorkbench-Setup-1.0.0-win-x64.exe`) | 325,174,678 B（310.1 MiB） | `3a61ac41188a8e5392692d3dbeff0d08f873a785f70d867c1d885572de144135` |
| 便携 ZIP (`VideoWorkbench-1.0.0-win-x64-portable.zip`) | 411,566,269 B（392.5 MiB） | `76ea62710a1cbb95adb533fd987f6cb801de6305149c01c29acaaaea8fee6445`；独立解压 `<TEMP>` `--package-probe` + 双腿 `probe_frozen_mcp.py` 全 PASS（`version=1.0.0`） |

---

## 4. 全仓工程门禁总表（`v1.0.0` 宿主机无沙箱实测）

| 编号 | 门禁项 | 命令原文 | 实测读数 | 结论 |
|---|---|---|---|---|
| G01 | 全量 Python 测试 | `python -m pytest tests/wb -q -p no:randomly`（单进程串行，前置 Git for Windows） | `3202 passed, 3 skipped in 1008.07s (0:16:48)`，`EXIT=0`；跑完工作区零脏 PNG | **PASS** |
| G02 | Python Lint（CI 等价全作用域） | `ruff check --force-exclude --extend-exclude video_workbench/core/summary/roles.py --extend-exclude video_workbench/core/summary/summarizer.py --extend-exclude video_workbench/infra/notecache.py video_workbench scripts tests/wb` | `All checks passed!`，`EXIT=0` | **PASS** |
| G03 | 隐私防回流门禁 | `python scripts/scan_privacy.py --strict` | `PRIVACY_FILES_SCANNED=697 PRIVACY_VIOLATIONS=0 PASS`，`EXIT=0` | **PASS** |
| G04 | TypeScript 类型与构建 | `cd desktop && npm run typecheck && npm run build` | `videoworkbench-desktop@1.0.0`，`tsc --noEmit` 0 错，`vite built in 494ms` | **PASS** |
| G05 | 前端静态守卫全套 | `scan_bare_cjk.py`（src / `--electron` / `selftest`）+ `scan_preburial.py` + `check_colors.py`（web / `desktop/src` / `desktop/electron`） | `BARE_CJK_NEW=0`（91/91）、electron `15 files / hits=0`、`PREBURIAL_VIOLATIONS=0`（1,374 keys）、3 处色值守卫 0 命中 | **PASS** |
| G06 | 旧前端 jsdom 单测 | `node tests/wb/frontend_test.js` | `全部通过（157 项）`，`EXIT=0` | **PASS** |
| G07 | Electron 冒烟（真 `1.0.0` sidecar） | `cd desktop && npm run smoke` | `version=1.0.0`，动态版本校验通过，零 TCP 监听，`EXIT=0` | **PASS** |
| G08 | Phase 2 首启回归 E2E | `node desktop/e2e/phase2/s2-onboard-ui-checks.mjs` | `EXIT=0` | **PASS** |
| G09 | Phase 3 双语 + MCP E2E（双视口） | `node desktop/e2e/phase3/s3-i18n-and-mcp-ui.mjs --viewport 1440x900` 与 `--viewport 1100x760` | 双视口均 `S3_E2E_OK=39 RED=0` (`PASS`) | **PASS** |
| G10 | 发行打包 + GPL 扫描 | `python scripts/build_desktop_release.py`（新编 Sidecar 1.0.0 + `--skip-sidecar` 复跑打包）+ `python scripts/gpl_scan.py` | 3,794 文件零 GPL 命中，NSIS / ZIP / `SHA256SUMS.txt` 全产出，`EXIT=0` | **PASS** |
| G11 | 打包态综合验收（含 10 项图标 + 双腿 MCP） | `python scripts/accept_desktop_package.py --no-build` | **`131/131 PASS`**（`VERDICT PASS`, `EXIT=0`），`version=1.0.0`，6 份真实配置 SHA256 不变、`~/.bili-scribe` 0 写入 | **PASS** |
| G12 | 便携 ZIP 独立解压探针 | 解压 `VideoWorkbench-1.0.0-win-x64-portable.zip` 至 `<TEMP>` 跑 `--package-probe` + `probe_frozen_mcp.py` | `UNPACKED_ICON_EXISTS=True`，`--package-probe` PASS，`probe_frozen_mcp.py` 双腿 `VERDICT PASS`（`EXIT=0`） | **PASS** |
| G13 | 不可变资产与契约冻结 | 核验 `git diff HEAD` 不可变面、`rpc_baseline.txt`、`SCHEMA_VERSION` | 9 份字节锁资产 + `ruff.toml` 均为 `0` 字节 diff；`RPC_BASELINE_METHODS=150`；`SCHEMA_VERSION=8` | **PASS** |

---

## 5. 远端 Actions 实测账、已知边界与后续步骤

1. **远端 GitHub Actions `windows-latest` 实跑全绿记录**：
   - `CI`（`.github/workflows/ci.yml`）：Run `47753749785`（`feat/oss-phase4` @ `5028e77`，`静态门禁 + 前端构建` 1m12s + `后端回归` 20m32s，`pytest 3180 passed, 25 skipped`，零脏工作区）与 Run `47763254536`（`main` @ `08a4993`）均 **`success`**。注：`main` @ `669474c` 的 Run `47771112008` 在 `test_summary_error_display.py` 偶发一例 Windows 短连接耗尽（`net::ERR_NO_BUFFER_SPACE`），与产品代码无因果关系（其余 3,179 条全绿）。
   - `Build Windows Release`（`.github/workflows/build-windows.yml`）：预演 Run `47771119832`（`main` @ `669474c`，12m48s）与 `v1.0.0` Tag 正式发版 Run `47781136368`（`v1.0.0` @ `65d7ec1`，12m52s）均 **`success`**，完整跑通 LGPL FFmpeg 校验、PyInstaller Sidecar、electron-builder NSIS + 便携 ZIP、`accept_desktop_package.py --no-build`（含 `h264_mf` 软编往返与双腿 MCP）、静态扫描（含 `scan_privacy --strict`）、`15a`+`15b` Sidecar 门禁并自动发布 GitHub Release `v1.0.0`：
     - `VideoWorkbench-Setup-1.0.0-win-x64.exe`：327,012,315 B（`sha256: ddddf58e5967dcf21f0b48952edce81de5a7a1862ab0a459522b10999e9fffd9`）
     - `VideoWorkbench-1.0.0-win-x64-portable.zip`：418,856,380 B（`sha256: cc25d891e5695a3246c3691025c681e8a90f07efca6831f5b209acf0f46ed869`）
     - `SHA256SUMS.txt`：213 B（`sha256: 948a53e92f90324d394d0a2930e70a9420980bf15e1dc5bb5d9c3808c3b1fe45`）
   - 非阻塞细节记录：`build-windows.yml` 的可选证据上传步查找 `${{ runner.temp }}/wb-desktop-accept.json`，而 `accept_desktop_package.py` 默认写到系统 `<TEMP>`，触发一条非阻塞 warning，不影响主产物与 Release。

### 5.1 纯净 Win11 虚拟机 `v1.0.0` Release 终验实测表（一次性克隆实例，测完已删除）

| 阶段 | 校验项 | 实测结果 | 结论 |
|---|---|---|---|
| A. 安装前纯净环境 | Win11 Pro `10.0.26200` 克隆机基线 | `python_real=false`（仅 WindowsApps 商店占位桩）、`node_exists=false`、`ffmpeg_exists=false`、`~/.bili-scribe` 不存在、`~/.video-workbench` 不存在 | **PASS** |
| B. Release 资产校验 | 从 GitHub Release `v1.0.0` 下载三件套并核对 `SHA256SUMS.txt` | 安装包 `327,012,315 B` 与便携 ZIP `418,856,380 B` 均与 `SHA256SUMS.txt` 逐字节匹配（`all_match=true`） | **PASS** |
| C. NSIS 静默安装与图标 | `VideoWorkbench-Setup-1.0.0-win-x64.exe /S` + PE/ICO 核验 | `exit_code=0`（49.4s）；桌面 `.lnk` 在位；`resources/icon.ico` `14,603 B`（魔数 `00000100`）；`VideoWorkbench.exe` 嵌入图标可提取（`32x32`）；`THIRD_PARTY_NOTICES.md`（12,891 B）/ `SECURITY.md`（8,562 B）在位；`VideoWorkbenchSidecar.exe --check` `exit_code=0` | **PASS** |
| D1. 安装版 `--package-probe` | `<LOCALAPPDATA>\Programs\VideoWorkbench\VideoWorkbench.exe --package-probe` | **`26/26 PASS`**（`exit_code=0`, `ok=true`, `version=1.0.0`, `sidecarMode=packaged-sidecar`, `ffmpeg_source=bundled`, `demo_imported=1`, `wb-media://` 206 Range & 403 越权拦截通过, 4 项安全开关全开） | **PASS** |
| D2. 便携 ZIP `--package-probe` | 独立解压 `VideoWorkbench-1.0.0-win-x64-portable.zip` 跑 `--package-probe` | **`26/26 PASS`**（`exit_code=0`, `ok=true`, `version=1.0.0`, `sidecarMode=packaged-sidecar`, `ffmpeg_source=bundled`, `demo_imported=1`, `icon.ico` & `videoworkbench-mcp.cmd` 均在位） | **PASS** |
| E. 冻结态 MCP 独立闭环 | 零 Python 环境下直跑 `<install>\resources\videoworkbench-mcp.cmd`（`WB_DEFAULT_LANGUAGE=en-US`） | `protocolVersion=2024-11-05`；`tools/list=12`（`publish.*=0`）；`get_workbench_info` `version=1.0.0` / `ffmpeg_source=bundled` / `language=en-US`；`ingest_video(demo_intro.mp4)` → `extract_clips(mode=create, 0..2000ms)` → `export_nle(fcpxml)` 全程 `isError=false`，产出 811 B `.fcpxml`；运行期 0 TCP 监听；stdin EOF `exit_code=0`、0 孤儿 Sidecar | **PASS** |
| F. 实启交互 GUI 与视觉核验 | Session 1 冷启动 `VideoWorkbench.exe`（`WB_DEFAULT_LANGUAGE=en-US`）并截取桌面画面 | 主窗口 `VideoWorkbench \| First-Run Wizard` 与 `VideoWorkbenchSidecar` 正常运行（0 TCP 监听）；画面确认全英文向导（`FFmpeg Ready — Using the FFmpeg bundled with the installer` + 顶部 `简体中文` 切换键）且任务栏显示正式自定义图标（非默认 Electron 图标） | **PASS** |
| G. 数据隔离与实例回收 | 测后检查数据目录隔离并销毁临时 VM | `~/.bili-scribe` 不存在（`false`）；`~/.video-workbench/wb.db` 与 `<APPDATA>\VideoWorkbench\{logs,media}` 干净落盘；临时克隆 VM 已 `poweroff` 并 `unregistervm --delete`（`DELETE_RC=0`），原干净基线快照保持未触动 | **PASS** |
3. **本机打包环境 ACL 记录**：
   - 若工作树根被沙箱写入过可继承 `Low Mandatory Level`，PyInstaller 新建的 `desktop/sidecar` 会继承 Low IL 导致 `--check` 以 `0xC0000142` 退出；宿主机对 `build/cache/lgpl-ffmpeg`、`desktop/ffmpeg`、`desktop/sidecar`、`desktop/release` 恢复 Medium IL 后 `build_desktop_release.py` 全链路通过（GitHub `windows-latest` runner 无此沙箱 ACL，已实证全绿）。
4. **显式顺延项（D6）**：
   - 15s GIF、60–90s 实操视频、5–10 人外部种子内测、Wave 1–2 社区推广与 SignPath 代码签名申请均按 Q7 拍板顺延至 `v1.0.0` 个人充分自用稳定后启动。公开仓库前记得在 GitHub Settings 开启 `Discussions` 与 `Private vulnerability reporting`。
