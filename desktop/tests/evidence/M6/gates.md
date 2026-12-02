# M6 九条终验门禁报告（t10 / verification-round-2 补测）

执行者：qa-e2e-parity-implementer（M6-3 / t10）  
执行时间：2026-12-02（本机）  
环境：`PYTHONIOENCODING=utf-8`；Python 使用 `C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe`，Ruff 使用同目录 `ruff.exe`；全程只跑命令、只读数，未改任何产品源码，未执行 `git add/commit/push`。

本轮为 t7（F1/F2/F6/F7，仅 `desktop/src/**`）与 t9（F3/F4/F5，打包）修复后的补测复验。t10 只修改 `desktop/e2e/m6/**` 与 `desktop/tests/evidence/M6/**`，未写 `desktop/src/**`、`desktop/electron-builder.yml`、`scripts/accept_desktop_package.py`。

## 逐条读数

| # | 命令原文 | 退出码 | 关键读数 |
|---|---|---|---|
| 1a | `cd desktop; npm run typecheck` | 0 | `tsc -p tsconfig.json --noEmit` 完成，无错误输出 |
| 1b | `cd desktop; npm run build` | 0 | `✓ 2360 modules transformed`；`dist/assets/index-BCVrl79U.js 1,092.82 kB`；`dist/assets/index-CH_ZA1AI.css 217.30 kB`；构建退出码 0 |
| 1c | `cd desktop; npm run smoke` | 0 | `.smoke/smoke.json`：`ok=true`；`checks.appShellRendered=true`、`checks.m2ShellBridge=true`、`checks.noTcpListeners=true`、`tcpListeners=[]`、`errors=[]`；`smoke finished exit=0` |
| 2a | `cd desktop; npm run test:m2` | 0 | `{"ok":true,"aggregate":{"empty":"none","single":"normal","multi":"normal","failed":"error","paused":"paused"}}`；heavy/powerSave/sound/pipeline/titleBar/cleanFeed 全通过 |
| 2b | `cd desktop; node e2e/m3/unit-checks.mjs` | 0 | `ok=51 red=0` |
| 2c | `cd desktop; node e2e/m4/unit-checks.mjs` | 0 | `ok=45 red=0 total=45`；`[m4-unit] VERDICT PASS` |
| 2d | `cd desktop; node e2e/m5/unit-checks.mjs` | 0 | `ok=32 red=0 total=32`；`[m5-unit] VERDICT PASS` |
| 2e | `cd desktop; node e2e/m6/unit-checks.mjs` | 0 | `ok=24 red=0 total=24`；`[m6-unit] VERDICT PASS`；5-jobs-status 表含 `succeeded: "已完成"`；新增能力项标签/顶层全字段回落断言 |
| 3 | `cd desktop; node e2e/m6/run.mjs` | 0 | `ok=74 red=0 blocked=0 console_errors=0 screenshots=15`；`[m6-e2e] VERDICT PASS`；4 份真实配置 sha256 前后完全一致；B 组含 `succeeded 终态显示「已完成」`；C 组新增 NLE 根/通道 `data-tier`、`data-compat-status` 渲染位断言 |
| 3b | `cd desktop; .venv/Scripts/python.exe e2e/m6/gen_report.py --check` | 0 | `[gen_report] CHECK PASS: report.md matches e2e-metrics.json and disk screenshots`；15 张截图字节数用 `os.stat` 现读；4/4 真实配置 sha256；注入一条多余 check 的临时副本时 `--check` 会打印 `LINE ... MISMATCH` 并 EXIT=1（负向验证通过） |
| 4a | `cd repo; .venv/Scripts/python.exe scripts/accept_desktop_package.py` | 0 | `VERDICT PASS (EXIT=0)`；38/38 checks PASS；`VideoWorkbench.exe 250417152 B`；`resources/app.asar 76464770 B`；`resources/sidecar/VideoWorkbenchSidecar.exe 25206073 B`；探针 `sidecarMode=packaged-sidecar`、RPC 往返成功；四不变量 true/false/true/true；`wb-media://` 206/403；零新增 TCP LISTENING；无 sidecar/helper 孤儿；四份真实配置 sha256 前后一致 |
| 4b | `cd repo; .venv/Scripts/python.exe scripts/accept_frozen_package.py dist/VideoWorkbench` | 0 | `合计：16/16 PASS`；`--check` 退出码 0；包内显示版本 == 仓库 `__version__`（0.5.0 / 0.5.0）；六个提示词真源字节数一致；`--roles` 六把角色 + 三把退役角色；验收前后三份真实配置一字未动 |
| 5a | `cd repo; .venv/Scripts/python.exe scripts/check_colors.py --root desktop/src` | 0 | `[check_colors] OK：...desktop\src 没有硬编码颜色（tokens.css 除外）`；命中 0 |
| 5b | `cd repo; .venv/Scripts/python.exe scripts/check_colors.py --root desktop/electron` | 0 | `[check_colors] OK：...desktop\electron 没有硬编码颜色（tokens.css 除外）`；命中 0 |
| 6 | `& 'C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe' -m pytest tests/wb -q` | 0 | `2550 passed, 1 skipped in 903.97s (0:15:03)`；`PYTEST_RC=0` |
| 7a | `& 'C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\ruff.exe' check 'scripts/accept_desktop_package.py' 'desktop/e2e/m6/gen_report.py' 'desktop/e2e/m6/seed_fixture.py' 'desktop/e2e/m6/scan_preburial.py'` | 0 | 范围：4 个 Python 文件（1 个打包验收脚本 + 3 个 M6 e2e）；`All checks passed!`；剩余 0 条 |
| 7b | `& 'C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\ruff.exe' format --check 'scripts/accept_desktop_package.py' 'desktop/e2e/m6/gen_report.py' 'desktop/e2e/m6/seed_fixture.py' 'desktop/e2e/m6/scan_preburial.py'` | 0 | 同一范围 4 个文件；`4 files already formatted`；待格式化 0 |
| 8 | `& 'C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe' 'desktop/e2e/m6/scan_preburial.py'` | 0 | `files_scanned=91`；`i18n_keys=835`；`p1_missing=0`；`p2_resolver_uses=53`；`p3_exports=True`、`p3_split_hits=0`、`p3_drive_hits=0`；`p4_platform_files=3`、`p4_process_hits=0`；`p5_checks={'P5_CHANNEL_ORDER': True, 'P5_DEFAULT_OTIO': True, 'P5_COMPAT_FALLBACK': True, 'P5_EXPLICIT_CHANNEL': True}`；`PREBURIAL_VIOLATIONS=0`、`PREBURIAL_VERDICT PASS` |
| 9 | `git status --porcelain -- bili_scribe video_workbench/resources/prompts video_workbench/config.py video_workbench/infra/db.py video_workbench/core/nle.py video_workbench/web video_workbench/core/summary/roles.py video_workbench/core/summary/summarizer.py video_workbench/infra/notecache.py` + HEAD 前后核对 | 0 | 输出为空（`STATUS_EMPTY`）；`HEAD=c2c84e24b8508fb9d439918a4fff05ae979bab21`；`git diff --cached --name-only` = 空（CACHED=0）；`git status --porcelain -- desktop/release desktop/dist desktop/dist-electron` 为空（RELEASE_STATUS_EMPTY）；未执行任何 `git add/commit/push` |

## Gate 3 顶栏修复复核（t5 → PASS）

t5 修复前：1100×720 studio/exhibition 的 7 个阶段 Tab 中 6 个标签溢出。t5 修复后本轮现跑：

- studio 1100×720：rail width=451 / scrollWidth=451 / clientWidth=451；7 Tab slack = 2.83 / 3.34 / 3.34 / 3.34 / 3.34 / 2.83 / 4.09（全部 > 0）；topbar scrollWidth=1098 / clientWidth=1098。
- exhibition 1100×720：同上 slack 2.83~4.09，全部可见、无省略、无横向滚动。
- ark 1100×720 与 1280×800 三皮肤：同为零省略、零横向滚动。
- 证据截图：[m6-E-studio-1100x720-workbench.png](../../../../docs/screenshots/desktop-pro-m6/m6-E-studio-1100x720-workbench.png)、[m6-E-exhibition-1100x720-workbench.png](../../../../docs/screenshots/desktop-pro-m6/m6-E-exhibition-1100x720-workbench.png)、[blocked-topbar-studio-1100x720.png](blocked-topbar-studio-1100x720.png)（修复前局部对照）。

## Gate 6 全量 pytest

命令：`$env:PATH='C:\Program Files\Git\cmd;'+$env:PATH; $env:PYTHONIOENCODING='utf-8'; Set-Location 'C:\Users\b1596\Desktop\videoworkbench（dsh）\repo'; & 'C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe' -m pytest tests/wb -q *> "$env:TEMP\wb-m6-t10-pytest.log"; echo PYTEST_RC=$LASTEXITCODE`

读数：`2550 passed, 1 skipped in 903.97s (0:15:03)`；`PYTEST_RC=0`（本机全量，包含 `test_summary_error_display.py` 的嵌套浏览器子进程，不是抽样）。

## Gate 8 负向证明（%TEMP% 夹具，未碰仓库文件）

`scan_preburial.py --root C:\Users\b1596\AppData\Local\Temp\m6-preburial-red`：注入 1 个裸 `t("missing.key")` 的临时 `src/App.tsx` 后，`p1_missing=1`、`PREBURIAL_VIOLATIONS=P1_MISSING_I18N_KEYS=1,...`、`PREBURIAL_VERDICT FAIL`、EXIT=1；同一命令在仓库 `desktop` 上 `PREBURIAL_VIOLATIONS=0`、`PREBURIAL_VERDICT PASS`、EXIT=0。说明 P1 判据不是恒绿。

## Gate 7 负向证明

本轮先实测到 `gen_report.py` 的 F401（`sys` 未使用）与两个文件待格式化 → 修正后同一命令 EXIT=0（4 files already formatted），说明门禁会红也会绿。

## Gate 9 final status

`HEAD=c2c84e24b8508fb9d439918a4fff05ae979bab21`；`git diff --cached --name-only` = 空（0 行，无 staged）。

`git status --porcelain -- bili_scribe video_workbench/resources/prompts video_workbench/config.py video_workbench/infra/db.py video_workbench/core/nle.py video_workbench/web video_workbench/core/summary/roles.py video_workbench/core/summary/summarizer.py video_workbench/infra/notecache.py` → 输出为空（STATUS_EMPTY）。`git status --porcelain -- desktop/release desktop/dist desktop/dist-electron` → 输出为空（RELEASE_STATUS_EMPTY）；`git check-ignore -v` 确认三者均被 `desktop/.gitignore` 忽略。

pytest 全量跑后产生的旧截图与 `desktop/tests/evidence/M4/unit-checks.json` 副作用，用 `git checkout -- desktop/tests/evidence/M4 docs/screenshots/bugfix-progress-onboard docs/screenshots/library-ia docs/screenshots/subtitle-export-ai-0.3.10 docs/screenshots/subtitle-optimize-0.3.15` 还原，还原后同一 status 命令为空。t10 本卡未写产品源码；产品侧改动来自 t7（desktop/src）与 t9（打包脚本/产物），未执行 `git add/commit/push`。

## 结论

第 1–9 条全部通过；Gate 3 `run.mjs` 为 `VERDICT PASS`（ok=74 red=0 blocked=0 console_errors=0 screenshots=15），无阻断项。F1 succeeded 与 F2 channel 级字段补测已进入 Gate 2e/3 证据；t5 顶栏阻断已关闭。
