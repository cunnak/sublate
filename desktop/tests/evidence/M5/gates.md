# M5 机械门禁报告（t21 / 最终构建）

执行者：qa-e2e-parity-implementer-m2  
执行时间：2026-12-02（本机）  
环境：`PYTHONIOENCODING=utf-8`；Python 使用 `C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe`，Ruff 使用同目录 `ruff.exe`；全程只跑命令、只读数，未改任何产品源码。

## 逐条读数

| # | 命令原文 | 退出码 | 关键读数 |
|---|---|---|---|
| 1a | `cd desktop; npm run typecheck` | 0 | `tsc -p tsconfig.json --noEmit` 完成，无错误输出 |
| 1b | `cd desktop; npm run build` | 0 | `build:electron` + `vite build`：`✓ 2346 modules transformed`；`dist/assets/index-CZHt5OMz.js 985.46 kB`；`✓ built in 452ms` |
| 1c | `cd desktop; npm run smoke` | 0 | `.smoke/smoke.json`：`ok=true`、`checks.appShellRendered=true`、`checks.noTcpListeners=true`、`tcpListeners=[]`、`errors=[]`；smoke finished exit=0 |
| 2a | `cd desktop; npm run test:m2` | 0 | `{"ok":true,"aggregate":{"empty":"none","single":"normal","multi":"normal","failed":"error","paused":"paused"}}`；heavy/powerSave/sound/pipeline/titleBar/cleanFeed 全通过 |
| 2b | `cd desktop; node e2e/m3/unit-checks.mjs` | 0 | `ok=51 red=0` |
| 2c | `cd desktop; node e2e/m4/unit-checks.mjs` | 0 | `ok=45 red=0 total=45`；`[m4-unit] VERDICT PASS` |
| 2d | `cd desktop; node e2e/m5/unit-checks.mjs` | 0 | `ok=32 red=0 total=32`；`[m5-unit] VERDICT PASS`（含 clip slice 纯函数 3 条） |
| 3 | `cd desktop; node e2e/m5/run.mjs` | 0 | `[m5-e2e] VERDICT PASS checks=74 failed=0 blocked=0 consoleErrors=0 screenshots=9`；4 份真实配置 sha256 4/4 前后逐字一致；B 组 split→历史面板跨步回退/前进→Ctrl+Z/Ctrl+Shift+Z + clip.export 真任务 succeeded（source=m5-source.mp4，bytes=79822，文件存在）；C 组恢复 `00:00:05:15`、`00:01.250 → 00:06.500`、clip_draft 1 段对齐真实 candidates；D 组 change-output / failed 重试 / params 原样保留；F 组三皮肤双视口全绿；末尾自动调用 `gen_report.py` 落 report.md |
| 3b | `& 'C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe' 'desktop/e2e/m5/gen_report.py' --check` | 0 | `[gen_report] CHECK PASS: report.md matches e2e-metrics.json and disk screenshots`；generatedAt: `2026-12-01T20:07:46.886Z`；checks=74、failed=0、blocked=0、consoleErrors=0；9 张截图字节数均用 os.stat 现读；4/4 配置 sha256；--check 漂移时 EXIT=1 并打印 `LINE 7 MISMATCH`（临时副本 checks: 74→75 验红） |
| 4 | `cd desktop; node e2e/m4/run.mjs` | 0 | `[m4-e2e] VERDICT PASS checks=60 failed=0 blocked=0 consoleErrors=0 screenshots=10`；BEFORE ` M desktop/tests/evidence/M4/unit-checks.json`；AFTER RUN 12 个路径（1 个 e2e-metrics + 1 个 unit-checks + 10 张截图）已用 `git checkout --` 还原；AFTER RESTORE status 为空 |
| 5a | `& 'C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe' scripts/check_colors.py --root desktop/src` | 0 | `[check_colors] OK：...desktop\src 没有硬编码颜色（tokens.css 除外）`；命中 0 |
| 5b | `& 'C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe' scripts/check_colors.py --root desktop/electron` | 0 | `[check_colors] OK：...desktop\electron 没有硬编码颜色（tokens.css 除外）`；命中 0 |
| 6a | `& 'C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe' -m pytest tests/wb/test_proxy_and_hwenc.py tests/wb/test_recovery.py tests/wb/test_exporter.py -q` | 0 | `96 passed in 2.48s` |
| 6b | `& 'C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\ruff.exe' check 'tests/wb/test_sidecar_pipe.py' 'tests/wb/test_exporter.py' 'tests/wb/test_proxy_and_hwenc.py' 'video_workbench/app/service.py' 'video_workbench/core/exporter.py' 'video_workbench/core/ffmpeg_errors.py' 'video_workbench/core/proxy.py' 'video_workbench/core/recovery.py' 'video_workbench/infra/resources.py' 'desktop/e2e/m5/gate7_extra.py' 'desktop/e2e/m5/gate7_scan.py' 'desktop/e2e/m5/gate7_scan_cjk.py' 'desktop/e2e/m5/seed_fixture.py' 'desktop/e2e/m5/gen_report.py'` | 0 | 范围：14 个 Python 文件（9 个产品/测试 + 5 个 e2e M5）；`All checks passed!`；剩余 0 条 |
| 6c | `& 'C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\ruff.exe' format --check --diff 'tests/wb/test_sidecar_pipe.py' 'tests/wb/test_exporter.py' 'tests/wb/test_proxy_and_hwenc.py' 'video_workbench/app/service.py' 'video_workbench/core/exporter.py' 'video_workbench/core/ffmpeg_errors.py' 'video_workbench/core/proxy.py' 'video_workbench/core/recovery.py' 'video_workbench/infra/resources.py' 'desktop/e2e/m5/gate7_extra.py' 'desktop/e2e/m5/gate7_scan.py' 'desktop/e2e/m5/gate7_scan_cjk.py' 'desktop/e2e/m5/seed_fixture.py' 'desktop/e2e/m5/gen_report.py'` | 0 | 范围：14 个 Python 文件（9 个产品/测试 + 5 个 e2e M5）；`14 files already formatted`；待格式化 0 |
| 7 | 扫描 `desktop/src/**`（91 个 .ts/.tsx/.js/.jsx/.css 文件） | 0 | `FILES_SCANNED=91`；`SPLIT_OR_CONCAT_HITS=0`、`DRIVE_REGEX_HITS=0`、`NEW_TSX_CJK_LINES=0`、`TOUCHED_TSX_CJK_LINES=0`、`PROCESS_PLATFORM_CODE_HITS=0`、`BILI_SCRIBE_CODE_HITS=0`、`RAW_ERROR_MESSAGE_HITS=0`、`RAW_ERROR_DOT_MESSAGE_HITS=0`；`RESOLVE_RPC_ERROR_HITS=4`、`RESOLVE_UNKNOWN_ERROR_HITS=42`（正常引用计数，不是违规；`resolveUnknownError` 是薄 wrapper，内部调用 `resolveRpcError`）；三个 gate7 脚本均以命中数为机械闸：任一违规 HITS/DRIVE/CJK 计数 > 0 → `EXIT=1`，全 0 → `EXIT=0` |
| 8 | `git status --porcelain -- bili_scribe video_workbench/resources/prompts video_workbench/config.py video_workbench/infra/db.py video_workbench/core/nle.py video_workbench/web video_workbench/core/summary/roles.py video_workbench/core/summary/summarizer.py video_workbench/infra/notecache.py` | 0 | 输出为空（`STATUS_EMPTY`） |
| 9 | HEAD 前后核对 + `git status --porcelain` | — | 初始/最终 HEAD 均为 `c63a812d8cf3c7a6b29b5f0c3681d076cd7a9d52`；`git diff --cached --name-only` = 空（`CACHED=0`）；未执行 `git add/commit/push`；M5 改动保持工作区未提交；`docs/screenshots/library-ia` status 为空 |

## Gate 7 scan commands

三个扫描脚本已随本报告入库，位于 `desktop/e2e/m5/`（原先只在 `%TEMP%`，不可复跑等于没有）。工作目录 `repo/`。

```
& 'C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe' 'desktop/e2e/m5/gate7_scan.py' 'desktop/src'
→ FILES_SCANNED=91, SPLIT_OR_CONCAT_HITS=0, DRIVE_REGEX_HITS=0 (EXIT=0)

& 'C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe' 'desktop/e2e/m5/gate7_scan_cjk.py' '.'
→ NEW_TSX_CJK_LINES=0, TOUCHED_TSX_CJK_LINES=0 (EXIT=0)

& 'C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe' 'desktop/e2e/m5/gate7_extra.py' 'desktop/src'
→ FILES_SCANNED=91, PROCESS_PLATFORM_CODE_HITS=0, BILI_SCRIBE_CODE_HITS=0, RESOLVE_RPC_ERROR_HITS=4, RESOLVE_UNKNOWN_ERROR_HITS=42, RAW_ERROR_MESSAGE_HITS=0, RAW_ERROR_DOT_MESSAGE_HITS=0 (EXIT=0)
```

退出码语义：三个脚本均为「任一违规 HITS/DRIVE/CJK 计数 > 0 则 `sys.exit(1)`，全 0 才 `EXIT=0`」；`RESOLVE_RPC_ERROR_HITS`/`RESOLVE_UNKNOWN_ERROR_HITS` 是正常引用计数（后者是前者的 wrapper），不参与违规判定。

### Gate 7 退出码负向证明（%TEMP% 夹具，未碰仓库文件）

```
gate7_scan.py：注入反斜杠 split 违规样本 → SPLIT_OR_CONCAT_HITS=1（EXIT=1）；删除样本 → SPLIT_OR_CONCAT_HITS=0（EXIT=0）
gate7_extra.py：注入 process.platform 违规样本 → PROCESS_PLATFORM_CODE_HITS=1（EXIT=1）；删除样本 → PROCESS_PLATFORM_CODE_HITS=0（EXIT=0）
gate7_extra.py：注入 raw `{item.errorMessage}` 渲染样本 → RAW_ERROR_MESSAGE_HITS=1（EXIT=1）；清空样本 → RAW_ERROR_MESSAGE_HITS=0（EXIT=0）
gate7_scan_cjk.py：注入中文违规样本 → NEW_TSX_CJK_LINES=1（EXIT=1）；清空样本 → NEW_TSX_CJK_LINES=0（EXIT=0）
```

## Gate 4 M4 还原前后 status

BEFORE（最终 M4 跑前，`git status --porcelain -- desktop/tests/evidence/M4 docs/screenshots/desktop-pro-m4`）：

```
 M desktop/tests/evidence/M4/unit-checks.json
```

AFTER RUN（M4 run 覆写）：

```
 M desktop/tests/evidence/M4/e2e-metrics.json
 M desktop/tests/evidence/M4/unit-checks.json
 M docs/screenshots/desktop-pro-m4/m4-A-palette-subtitle.png
 M docs/screenshots/desktop-pro-m4/m4-B-keymap-conflict.png
 M docs/screenshots/desktop-pro-m4/m4-C-probe-drop.png
 M docs/screenshots/desktop-pro-m4/m4-E-scrubby.png
 M docs/screenshots/desktop-pro-m4/m4-F-ark-1100x720-workbench.png
 M docs/screenshots/desktop-pro-m4/m4-F-ark-1280x800-workbench.png
 M docs/screenshots/desktop-pro-m4/m4-F-exhibition-1100x720-workbench.png
 M docs/screenshots/desktop-pro-m4/m4-F-exhibition-1280x800-workbench.png
 M docs/screenshots/desktop-pro-m4/m4-F-studio-1100x720-workbench.png
 M docs/screenshots/desktop-pro-m4/m4-F-studio-1280x800-workbench.png
```

执行还原：`git checkout -- desktop/tests/evidence/M4 docs/screenshots/desktop-pro-m4`；AFTER RESTORE status 为空。

## docs/screenshots/library-ia status

BEFORE：`git status --porcelain -- docs/screenshots/library-ia` → `EMPTY`（未触碰，无需还原）  
AFTER：同一命令 → `EMPTY`。

## Gate 9 final status

`git rev-parse HEAD` = `c63a812d8cf3c7a6b29b5f0c3681d076cd7a9d52`；`git diff --cached --name-only` = 空（0 行，无 staged）。  
`docs/screenshots/library-ia` status：空（未触碰，无需还原）。

`git status --porcelain -- desktop/e2e/m5 desktop/tests/evidence/M5 docs/screenshots/desktop-pro-m5 desktop/src desktop/shared/ipc-contract.ts tests/wb video_workbench`：

```
HEAD=c63a812d8cf3c7a6b29b5f0c3681d076cd7a9d52
CACHED=0
 M desktop/shared/ipc-contract.ts
 M desktop/src/i18n/zh-CN.ts
 M desktop/src/panels/ExportQueuePanel.tsx
 M desktop/src/panels/HistoryPanel.tsx
 M desktop/src/panels/SubtitleTablePanel.tsx
 M desktop/src/panels/TimelinePanel.tsx
 M desktop/src/panels/timeline-menu.ts
 M desktop/src/styles/tokens.css
 M desktop/src/styles/workspace.css
 M desktop/src/system/rpc.ts
 M desktop/src/workspace/WorkbenchShell.tsx
 M tests/wb/rpc_baseline.txt
 M tests/wb/test_sidecar_pipe.py
 M video_workbench/app/service.py
 M video_workbench/core/exporter.py
 M video_workbench/core/recovery.py
 M video_workbench/infra/resources.py
?? desktop/e2e/m5/
?? desktop/src/components/RecoveryModal.tsx
?? desktop/src/components/StatusBar.tsx
?? desktop/src/history/
?? desktop/src/recovery/
?? desktop/src/styles/m5.css
?? desktop/src/timeline/
?? desktop/tests/evidence/M5/
?? docs/screenshots/desktop-pro-m5/
?? tests/wb/test_exporter.py
?? tests/wb/test_proxy_and_hwenc.py
?? video_workbench/core/ffmpeg_errors.py
?? video_workbench/core/proxy.py
```

## 结论

第 1–8 条全部通过；第 9 条（独立只读 `spec-and-quality-reviewer` 签 APPROVED）不在本卡范围，由审查员执行。本轮 t23 修补：Gate 6b/6c 覆盖 5 个 e2e M5 Python 文件（14 文件 check/format 均 0 报错），Gate 7 三个扫描脚本已改为违规命中即 `EXIT=1` 并完成负向证明。全程未执行 `git add` / `git commit` / `git push`。
