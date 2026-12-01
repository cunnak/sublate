# M1-QA 验收报告（t9）

- 任务：M1-QA：全门禁、真窗三皮肤双视口截图、配置 sha256 与证据包
- 执行人：qa-e2e-parity-implementer（本卡唯一写者）
- 仓库：`C:\Users\b1596\Desktop\videoworkbench（dsh）\repo`
- 分支：`feat/desktop-pro-redesign`
- 执行时间：2026-12-01 07:38–08:05（本地；token 修复后重跑 08:03–08:05）
- 结论：**PASS**。8 组门禁全部通过。token 全量矩阵 48 个组合均 ≥4.5:1（studio 最小 4.66、ark 4.55、exhibition 4.62）；上一轮 F1 的修复已按 D4.3 修订落地并复验。未修改产品源码；未执行任何 git 写命令。
- 环境：Windows-11-10.0.26200-SP0；Electron 45.5.0；Chrome 156.0.8078.109；Node 24.16.0；npm 11.13.0；Python 3.14.0（`C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe`）。

## 结果总表

| # | 门禁 | 结果 | 关键读数 |
|---|---|---|---|
| 1 | check_colors desktop/src、desktop/electron | **PASS** | `CHECK_COLORS_SRC_EXIT=0`；`CHECK_COLORS_ELECTRON_EXIT=0` |
| 2 | package-lock 与已安装依赖许可证零 GPL/AGPL | **PASS** | lock 373 包扫描，denied 0；node_modules 332 包扫描，denied 0；GPL 文本命中全 0 |
| 3 | 三皮肤全部语义文字/背景对比度 ≥4.5:1 | **PASS** | Showcase 可见文字全通过（min studio 5.40 / ark 6.06 / exhibition 5.80）；token 全量矩阵 48 个组合全 ≥4.5（最小 4.55，见 §3） |
| 4 | 真 Electron 窗口 E2E：3 皮肤 × 2 视口、ThemeMenu/Select、零横向滚动/重叠/console error、本地字体真实加载 | **PASS** | 14 张 1280×800/1100×720 截图；hscroll false；overlap 0；consoleErrors 0；Geist/MiSans loaded |
| 5 | pytest tests/wb -q 全量、ruff check/format | **PASS** | 2447 passed, 1 skipped in 952.86s（exit 0）；ruff check 0；format 5 files already formatted；config 专项 114 passed |
| 6 | desktop typecheck/build/smoke、CSP、零 TCP 新增监听 | **PASS** | typecheck 0；build 0；smoke 0；smoke.json ok=true；CSP 含 `connect-src 'none'`；监听 90→90，新增 0 |
| 7 | 三个真实配置 sha256 before/after | **PASS** | 三份绝对值均逐字一致（见 §7） |
| 8 | M1 证据包 + 截图落盘 | **PASS** | `desktop/tests/evidence/M1/report.md` + `docs/screenshots/desktop-pro-m1/qa-report.md`；14 张截图源/副本 sha 一致 |

## 1. check_colors（desktop/src + desktop/electron）

命令原文（工作目录 `repo`）：

```powershell
& "C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe" scripts/check_colors.py --root desktop/src
& "C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe" scripts/check_colors.py --root desktop/electron
```

读数：

```text
[check_colors] OK：C:\Users\b1596\Desktop\videoworkbench（dsh）\repo\desktop\src 没有硬编码颜色（tokens.css 除外）
CHECK_COLORS_SRC_EXIT=0
[check_colors] OK：C:\Users\b1596\Desktop\videoworkbench（dsh）\repo\desktop\electron 没有硬编码颜色（tokens.css 除外）
CHECK_COLORS_ELECTRON_EXIT=0
```

证据：`desktop/tests/evidence/M1/check-colors.txt`。

## 2. 依赖许可证扫描（零 GPL/AGPL）

命令原文（工作目录 `repo\desktop`）：

```powershell
node e2e/m1/license-scan.mjs
node e2e/m1/license-scan-installed.mjs
```

读数：

| 扫描对象 | 包数 | 有 license 字段 | missingLicense | deniedCount | GPL-2.0/GPL-3.0/AGPL-3.0/SSPL 文本命中 |
|---|---:|---:|---:|---:|---:|
| `desktop/package-lock.json` | 373 | 373 | 0 | 0 | 0 / 0 / 0 / 0 |
| `desktop/node_modules`（实际安装） | 332 | 332 | 0 | 0 | 同 deny-list 过滤后 0 |

lock 分布：MIT 287、ISC 36、MPL-2.0 12、BSD-3-Clause 10、BlueOak-1.0.0 9、Apache-2.0 8、BSD-2-Clause 5、Python-2.0 1、其余 5 个为 WTFPL/0BSD/CC0 变体。MPL-2.0 不在 deny-list，未计入失败。

证据：`desktop/tests/evidence/M1/license-scan.json`、`desktop/tests/evidence/M1/license-scan-installed.json`。两个脚本 exit 0。

## 3. 三皮肤对比度（PASS）

### 3.1 Showcase 实际可见文字组合（每个文本节点独立计算有效背景）

方法：真 Electron 窗口 1280×800，遍历可见文本节点，沿 DOM 祖先链做 sRGB 合成计算；每个节点取最接近的实际背景。同一页面另在 1100×720 复测。

| 皮肤 | 视口 | 可见文本节点 | 最小对比度 | <4.5 节点数 | 结果 |
|---|---|---:|---:|---:|---|
| studio | 1280×800 | 32 | 5.4 | 0 | PASS |
| studio | 1100×720 | 32 | 5.4 | 0 | PASS |
| ark | 1280×800 | 32 | 6.06 | 0 | PASS |
| ark | 1100×720 | 32 | 6.06 | 0 | PASS |
| exhibition | 1280×800 | 32 | 5.8 | 0 | PASS |
| exhibition | 1100×720 | 32 | 5.8 | 0 | PASS |

最小项仍为「视频工作台桌面端 · MIT 协议」12px 卡片说明；token 修复后 studio 最小值由 4.64 提升至 5.40。

### 3.2 Token 全量矩阵（text / text-2 / muted / dim × bg / panel / panel-2 / panel-3）

数值来自真窗 `getComputedStyle` 读取的 CSS 变量，按 sRGB 相对亮度计算；本轮全部 48 个组合均 ≥4.5:1。

**studio**

| 文字色 | --bg | --panel | --panel-2 | --panel-3 |
|---|---|---|---|---|
| --text | 15.19 | 13.98 | 12.67 | 11.20 |
| --text-2 | 10.19 | 9.38 | 8.50 | 7.51 |
| --muted | 6.47 | 5.95 | 5.40 | 4.77 |
| --dim | 6.32 | 5.81 | 5.27 | 4.66 |

**ark**

| 文字色 | --bg | --panel | --panel-2 | --panel-3 |
|---|---|---|---|---|
| --text | 17.94 | 16.86 | 15.65 | 14.14 |
| --text-2 | 12.22 | 11.48 | 10.66 | 9.63 |
| --muted | 6.94 | 6.52 | 6.06 | 5.47 |
| --dim | 5.77 | 5.42 | 5.04 | 4.55 |

**exhibition**

| 文字色 | --bg | --panel | --panel-2 | --panel-3 |
|---|---|---|---|---|
| --text | 16.82 | 18.04 | 16.08 | 14.68 |
| --text-2 | 10.87 | 11.66 | 10.39 | 9.48 |
| --muted | 6.07 | 6.51 | 5.80 | 5.30 |
| --dim | 5.30 | 5.68 | 5.06 | 4.62 |

### 3.3 system 映射

| 检查 | 结果 | 差异键 |
|---|---|---|
| system + prefers-color-scheme: dark == studio | true | 无 |
| system + prefers-color-scheme: light == exhibition | true | 无 |

### 3.4 Token 修复复验

上一轮 F1 的 7 个低对比组合已修复：`docs/decisions-desktop-pro-redesign.md` D4.3 补充了 M1 对比度修订说明；`tokens.css` 现值为 studio `--muted #9A9AA1`、`--dim #9898A0`；ark `--dim #828D88`；exhibition `--dim #5F6965`；system 深/浅同步。真窗重跑后无失败项（失败组合 0），QA 未改产品源码。

## 4. Electron 真窗 E2E（3 皮肤 × 2 视口）

命令原文（工作目录 `repo\desktop\e2e`）：

```powershell
node m1/run.mjs
```

读数：`[e2e] VERDICT PASS`；app 启动参数 `--remote-debugging-port` 走 CDP，真 Electron 窗口（Chrome/156.0.8078.109），渲染生产构建 `desktop/dist`。

### 4.1 布局与交互断言

| 皮肤 | 视口 | scrollWidth / clientWidth | 横向滚动 | 文字重叠对数 | consoleErrors |
|---|---|---:|---|---:|---:|
| studio | 1280×800 | 1270 / 1270 | false | 0 | 0 |
| studio | 1100×720 | 1090 / 1090 | false | 0 | 0 |
| ark | 1280×800 | 1270 / 1270 | false | 0 | 0 |
| ark | 1100×720 | 1090 / 1090 | false | 0 | 0 |
| exhibition | 1280×800 | 1270 / 1270 | false | 0 | 0 |
| exhibition | 1100×720 | 1090 / 1090 | false | 0 | 0 |

每套皮肤额外执行 ThemeMenu 展开与 Select 下拉展开各一次并截图；页面为 M1 Showcase（`data-testid="showcase-view"`）。

### 4.2 本地字体真实加载

- `document.fonts.check('16px Geist') = true`、`document.fonts.check('16px MiSans') = true`、`document.fonts.check('16px "Geist Mono"') = true`（三皮肤两种视口均 true）。
- `document.fonts` 状态：Geist（100–900，loaded）、Geist Mono（100–900，loaded）、MiSans（400/500/600，均 loaded）。
- computed `body font-family` = `Geist, MiSans, "Microsoft YaHei UI", sans-serif`。
- 实际宽度测量：Geist 文本 123.47px vs fallback 127.25px（不同，证明不是 fallback 顶替）。
- CSSOM `@font-face` 的 5 条 src 均指向本地 `./*.woff2`；文件哈希见 `font-hashes.txt`（源 `desktop/assets/fonts` 与 `desktop/dist/assets` 5 对全部相同）。
- `performance.getEntriesByType('resource')` 在 Electron `file://` 生产页只返回 6 条导航/绘制条目，未列出字体子资源；因此以 `document.fonts.check` + FontFaceSet loaded + CSSOM 规则 + 源/产物字节哈希作为加载证据，不把空 resource entries 当作未加载。

### 4.3 截图（14 张，全部真实存在）

| 文件 | 像素 | 字节 |
|---|---:|---:|
| m1-studio-1280x800.png | 1280×800 | 82929 |
| m1-studio-theme-menu-1280x800.png | 1280×800 | 95165 |
| m1-studio-select-1280x800.png | 1280×800 | 91827 |
| m1-studio-1100x720.png | 1100×720 | 77030 |
| m1-ark-1280x800.png | 1280×800 | 82139 |
| m1-ark-theme-menu-1280x800.png | 1280×800 | 93725 |
| m1-ark-select-1280x800.png | 1280×800 | 90776 |
| m1-ark-1100x720.png | 1100×720 | 76233 |
| m1-exhibition-1280x800.png | 1280×800 | 82705 |
| m1-exhibition-theme-menu-1280x800.png | 1280×800 | 96570 |
| m1-exhibition-select-1280x800.png | 1280×800 | 90455 |
| m1-exhibition-1100x720.png | 1100×720 | 76893 |
| m1-system-dark-1280x800.png | 1280×800 | 82510 |
| m1-system-light-1280x800.png | 1280×800 | 82613 |

源目录 `desktop/tests/evidence/M1/screenshots/` 与交付目录 `docs/screenshots/desktop-pro-m1/` 逐文件 SHA256 相同（`SCREENSHOT_MISMATCH_COUNT=0`，见 `screenshots-manifest.json`）。收口时源副本已按字节去重删除，`docs/screenshots/desktop-pro-m1/` 为唯一留存副本。

## 5. pytest 全量与 ruff

### 5.1 pytest tests/wb -q

命令原文（工作目录 `repo`）：

```powershell
& "C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe" -m pytest tests/wb -q
```

读数：`2447 passed, 1 skipped in 952.86s (0:15:52)`；后台 job `pwsh-234d1b2b85b8462c` 状态 completed，exit code 0。证据：`desktop/tests/evidence/M1/pytest-tests-wb.log`。

M1 配置专项（因为 PowerShell 不会把 glob 直接展开给原生 exe，用展开后的文件列表）：

```powershell
$files = Get-ChildItem -LiteralPath "tests\wb" -Filter "test_config*.py" | ForEach-Object { $_.FullName }
& "C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe" -m pytest @files -q
```

读数：`114 passed in 8.45s`，`PYTEST_CONFIG_EXIT=0`。覆盖 `test_config.py`、`test_config_desktop_prefs.py`、`test_config_home_split.py`、`test_config_migration_notice.py`、`test_config_shared.py`。证据：`desktop/tests/evidence/M1/pytest-test-config.log`。

### 5.2 ruff check / format --check

改动过的 Python 文件：`video_workbench/app/service.py`、`video_workbench/app/sidecar.py`、`video_workbench/config.py`、`tests/wb/test_config_desktop_prefs.py`、`tests/wb/test_sidecar_pipe.py`。

命令原文：

```powershell
& "C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\ruff.exe" check video_workbench/app/service.py video_workbench/app/sidecar.py video_workbench/config.py tests/wb/test_config_desktop_prefs.py tests/wb/test_sidecar_pipe.py
& "C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\ruff.exe" format --check --diff video_workbench/app/service.py video_workbench/app/sidecar.py video_workbench/config.py tests/wb/test_config_desktop_prefs.py tests/wb/test_sidecar_pipe.py
```

读数：`All checks passed!`；`5 files already formatted`；`RUFF_CHECK_EXIT=0`、`RUFF_FORMAT_EXIT=0`。证据：`desktop/tests/evidence/M1/ruff.log`。

### 5.3 配置投影专项（plan §M1 门禁 3）

命令原文（工作目录 `repo`）：

```powershell
& "C:\\Users\\b1596\\Desktop\\视频内容总结\\.venv\\Scripts\\python.exe" -m pytest tests/wb/test_config_desktop_prefs.py -q
```

读数：`6 passed in 7.82s`；`PYTEST_DESKTOP_PREFS_EXIT=0`。覆盖：`test_skin_projection_never_leaks_studio_or_system`（studio→ark、exhibition→exhibition、ark→ark）、`test_system_skin_uses_resolved_theme_and_falls_back_to_ark`（system dark→ark、light→exhibition、未知→ark，且 workbench.json 保留 system）、`test_bili_scribe_loader_reads_the_written_config_yaml`（真实 `bili_scribe.config.AppConfig.load` 零报错）。证据：`desktop/tests/evidence/M1/pytest-desktop-prefs.log`。

## 6. desktop typecheck / build / smoke、CSP、零 TCP

### 6.1 typecheck 与 build

命令原文（工作目录 `repo\desktop`）：

```powershell
npm run typecheck
npm run build
```

读数：`TYPECHECK_EXIT=0`；`BUILD_EXIT=0`。build 产物：`dist/index.html 0.65 kB`、`index-RC7wCl1c.css 19.48 kB`、`index-BLAUgBnR.js 359.04 kB`、5 个 woff2 字体（Geist 69.48 kB、GeistMono 71.21 kB、MiSans 4.86/4.94/5.03 MB）。证据：`desktop/tests/evidence/M1/typecheck-build.log`。

### 6.2 smoke

命令原文（工作目录 `repo\desktop`）：

```powershell
npm run smoke
```

读数：日志末行 `smoke finished exit=0`；`smoke.json.ok=true`；11/11 checks true（`appInfoOk`、`firstRangeStatus206`、`rangeProbe206`、`rangeHeadersOk`、`readyStateAtLeast2`、`seekedToHalf`、`unauthorized403`、`smokeConfigIsolated`、`appShellRendered`、`netstatOk`、`noTcpListeners`）。app = VideoWorkbench 0.5.0；smoke 配置隔离路径 `C:\Users\b1596\AppData\Local\Temp\wb-smoke-config-QcbyY4\config.yaml`，结束后已清理。证据：`desktop/tests/evidence/M1/smoke.json`、`smoke-run.log`。

### 6.3 CSP

命令原文：

```powershell
Select-String -LiteralPath "desktop\dist\index.html" -Pattern "connect-src 'none'"
```

读数：`BUILT_INDEX_CSP_CONNECT_SRC_NONE_MATCHES=1`；构建后的 CSP 为 `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; media-src 'self' wb-media:; connect-src 'none'; font-src 'self' data:`。证据：`desktop/tests/evidence/M1/csp-check.txt`。

### 6.4 零 TCP 新增监听

命令/方法：smoke 前后各取一次 `Get-NetTCPConnection -State Listen`，并与 `smoke.json.tcpListeners` 对照。

读数：baseline=90，after=90，added=0，removed=0；`smoke.json.tcpListeners=[]`；`checks.noTcpListeners=true`、`checks.netstatOk=true`。证据：`desktop/tests/evidence/M1/zero-port-check.txt`、`listening-before.txt`、`listening-after-smoke.txt`。

## 7. 三个真实配置 sha256（before / after，绝对路径）

命令原文：

```powershell
Get-FileHash -LiteralPath <绝对路径> -Algorithm SHA256
(Get-Item -LiteralPath <绝对路径>).Length
```

| 配置文件（绝对路径） | before SHA256 | before 字节 | after SHA256 | after 字节 | 一致 |
|---|---|---|---:|---|---:|---|
| C:\Users\b1596\.video-workbench\config.yaml | 83a76d0fa01804d991caae157b0a50091aa7ed7659cb113905d14d2161bb8b0e | 4802 | 83a76d0fa01804d991caae157b0a50091aa7ed7659cb113905d14d2161bb8b0e | 4802 | true |
| C:\Users\b1596\.bili-scribe\config.yaml | 619e28cfef528d0091cf1042932bcf201e30e08162cd35de46a22a76b37bc441 | 4372 | 619e28cfef528d0091cf1042932bcf201e30e08162cd35de46a22a76b37bc441 | 4372 | true |
| C:\Users\b1596\.bili-scribe\workbench.json | 0afac4091c905abccbb7b21a161a6d985f2dcc21e176cb8bdebeb8af6428fcb8 | 4298 | 0afac4091c905abccbb7b21a161a6d985f2dcc21e176cb8bdebeb8af6428fcb8 | 4298 | true |

before 为本卡开工时读数，与 lead 提供的基线一致；整个 E2E/smoke 使用隔离 temp 配置，真实三份未被写入。证据：`desktop/tests/evidence/M1/config-sha256.txt`。

## 8. 证据包与截图落盘

- 证据包：`desktop/tests/evidence/M1/report.md`（本文件）
- 交付副本：`docs/screenshots/desktop-pro-m1/qa-report.md`
- 截图：`docs/screenshots/desktop-pro-m1/` 14 张（唯一留存副本）；原 `desktop/tests/evidence/M1/screenshots/` 14 张源副本已在收口时按 SHA256 全匹配后去重删除；`screenshots-manifest.json` 保留每张 SourceSha/CopySha/Match 记录。
- 机器指标：`desktop/tests/evidence/M1/e2e-metrics.json`（含每皮肤/每视口 token、可见文字、scroll、overlap、fonts）
- 对比度明细：`desktop/tests/evidence/M1/contrast-matrix.md`
- 字体哈希：`desktop/tests/evidence/M1/font-hashes.txt`、`font-provenance.md`
- 其他日志：`check-colors.txt`、`license-scan.json`、`license-scan-installed.json`、`pytest-tests-wb.log`、`pytest-test-config.log`、`pytest-desktop-prefs.log`、`ruff.log`、`typecheck-build.log`、`smoke-run.log`、`csp-check.txt`、`zero-port-check.txt`、`config-sha256.txt`、`e2e-run.log`。

## 9. 发现的问题与未验证项

**F1（已修复并复验，P1→关闭）**：上一轮 token 全量对比度 7 个组合 <4.5:1；本轮已按 D4.3 修订调整 `tokens.css`，真窗重跑 48 个组合全部 ≥4.5:1（最小 studio 4.66 / ark 4.55 / exhibition 4.62），见 §3.4。QA 未改产品源码。

**未验证/限制**：

1. 截图只做布局/字体/滚动/重叠的机械断言；视觉审美与信息层级仍需 lead/评审人工看图（14 张路径见 §4.3）。
2. `performance.getEntriesByType('resource')` 在 Electron `file://` 生产页不返回字体子资源，无法用资源条目做字体加载证据；已用 FontFaceSet 状态、computed style、CSSOM @font-face、源/产物 SHA256 四路替代（见 §4.2）。
3. 本卡未验证真机 DPI 150%、多显示器、Windows 标题栏 Mica/Snap Layouts（属 M2 范围）；M1 只验证 1280×800 与 1100×720。
4. `npm run smoke` 是真实 Electron 启动 smoke（不是纯静态），但其配置为隔离 temp；真实用户配置的三份哈希已单独验证为零变更。
5. 全量 pytest 耗时 952.86s，长于 M0 记录的约 15 分钟属正常范围（含新增 config/desktop 测试与慢速 summary teeth 子进程）；无失败。
6. 未执行 git 写命令；未改产品源码。工作区里其他成员已有的改动不在本报告归属范围。

## 10. 原始证据索引

| 文件 | 用途 |
|---|---|
| `desktop/tests/evidence/M1/e2e-metrics.json` | E2E 全量指标（皮肤/视口/token/滚动/重叠/字体/system） |
| `desktop/tests/evidence/M1/contrast-matrix.md` | 对比度 token 矩阵与可见文字表 |
| `desktop/tests/evidence/M1/e2e-run.log` | E2E 启动、截图与每皮肤读数 |
| `desktop/tests/evidence/M1/screenshots-manifest.json` | 14 张源/副本 SHA256 |
| `desktop/tests/evidence/M1/smoke.json` | smoke 11 项 checks、appInfo、tcpListeners |
| `desktop/tests/evidence/M1/config-sha256.txt` | 三份真实配置 before/after |
| `desktop/tests/evidence/M1/font-hashes.txt` | 5 个字体源/产物哈希 |
| `desktop/tests/evidence/M1/pytest-tests-wb.log` | 全量 pytest 汇总 |
| `desktop/tests/evidence/M1/pytest-test-config.log` | 配置专项 114 passed |
| `desktop/tests/evidence/M1/ruff.log` | ruff check/format 两行读数 |
| `desktop/tests/evidence/M1/typecheck-build.log` | typecheck/build exit 0 |
| `desktop/tests/evidence/M1/check-colors.txt` | 两个 root exit 0 |
| `desktop/tests/evidence/M1/license-scan*.json` | lock/安装依赖许可证统计 |
| `desktop/tests/evidence/M1/zero-port-check.txt` | 90→90、added 0 |
| `desktop/tests/evidence/M1/csp-check.txt` | 构建产物 CSP |

> 结论重申：**PASS**，8 组门禁全部通过；token 修复已由真窗重跑复验，截图与证据包已更新。
