# Post-M6 批次 1 · QA 机械门禁证据

- 生成时间：2026-12-02
- 执行者：qa-e2e-verifier（team post-m6-b1，attempt 见任务板）
- 工作树：`C:\Users\b1596\Desktop\videoworkbench（dsh）\repo`，分支 `feat/desktop-pro-redesign`
- 结论：**全部 §2.4 门禁 PASS（EXIT=0）**

## 1. 批次 1 新增门禁

| # | 命令原文（cwd=`desktop/`） | EXIT | 读数 |
|---|---|---:|---|
| 1 | `node e2e/post-m6-b1/check_css_classes.mjs` | 0 | `page_files=11 css_files=14 defined_classes=551 static_class_tokens=169 missing=0` / `CSS_CLASS_VERDICT PASS`；牙齿：临时副本注入 `.ghost-class` → EXIT 1 + `MISSING .ghost-class` |
| 2 | `node e2e/post-m6-b1/unit-checks.mjs` | 0 | `ok=4 red=0 total=4` / `[post-m6-b1-unit] VERDICT PASS`；覆盖 assetKindLabel 10 类型、Scrubby parseTypedValue 12 例 + 直输/上下键 + 88px、palette-close + `palette.close`、CSS 门禁自身牙齿 |
| 3 | `node e2e/post-m6-b1/run.mjs` | 0 | `ok=60 red=0 blocked=0 console_errors=0 screenshots=11` / `[post-m6-b1-e2e] VERDICT PASS`；真实 Electron 1920×1080 + 1280×800/1100×720 三皮肤矩阵；真实四份配置 sha256 前后逐字一致；含 B1-1R 素材库列截断断言 |

证据文件：
- `desktop/tests/evidence/PostM6-B1/e2e-metrics.json`
- `desktop/tests/evidence/PostM6-B1/run-summary.md`
- `desktop/tests/evidence/PostM6-B1/unit-checks.json`

## 2. §2.4 既有门禁复跑（cwd=`desktop/`）

| # | 命令原文 | EXIT | 读数 |
|---|---|---:|---|
| 4 | `npm run typecheck` | 0 | `tsc -p tsconfig.json --noEmit` 无错误 |
| 5 | `npm run build` | 0 | `build:electron` + `vite build` 成功 |
| 6 | `npm run test:m2` | 0 | `build:electron` + `m2-selftest.cjs` 全部通过 |
| 7 | `node e2e/m3/unit-checks.mjs` | 0 | 全部 PASS |
| 8 | `node e2e/m4/unit-checks.mjs` | 0 | 全部 PASS |
| 9 | `node e2e/m5/unit-checks.mjs` | 0 | 全部 PASS |
| 10 | `node e2e/m6/unit-checks.mjs` | 0 | `ok=24 red=0 total=24` / `[m6-unit] VERDICT PASS` |
| 11 | `NODE_OPTIONS="--require <repo>/desktop/e2e/post-m6-b1/electron-userdata-preload.cjs" WB_E2E_USER_DATA="<TEMP>/wb-m6-profile2" node e2e/m6/run.mjs` | 0 | `ok=74 red=0 blocked=0 console_errors=0 screenshots=15` / `[m6-e2e] VERDICT PASS` |

> #11 环境说明：本机 `repo/desktop/release/win-unpacked/VideoWorkbench.exe`（PID 33008）正在运行并占用共享的 `%APPDATA%\videoworkbench-desktop`，Electron 单实例锁会让裸命令直接退出（读数为 `electron.launch: Target page, context or browser has been closed`，EXIT=2）。`electron-userdata-preload.cjs` 只给被测 Electron 子进程追加 `--user-data-dir=<TEMP 唯一目录>`，不修改 `e2e/m6/run.mjs` 或任何产品源码；隔离后同一测试 74 项全绿。若关闭该外部实例，裸 `node e2e/m6/run.mjs` 等价。

## 3. §2.4 既有门禁复跑（cwd=`repo/`）

| # | 命令原文 | EXIT | 读数 |
|---|---|---:|---|
| 12 | `C:/Users/b1596/Desktop/视频内容总结/.venv/Scripts/python.exe scripts/check_colors.py --root desktop/src` | 0 | `[check_colors] OK：...desktop/src 没有硬编码颜色（tokens.css 除外）` |
| 13 | `C:/Users/b1596/Desktop/视频内容总结/.venv/Scripts/python.exe scripts/check_colors.py --root desktop/electron` | 0 | `[check_colors] OK：...desktop/electron 没有硬编码颜色` |
| 14 | `C:/Users/b1596/Desktop/视频内容总结/.venv/Scripts/python.exe desktop/e2e/m6/scan_preburial.py` | 0 | `files_scanned=91 i18n_keys=836 p1_missing=0 p2_resolver_uses=53 p3_exports=True p3_split_hits=0 p3_drive_hits=0 p4_process_hits=0 PREBURIAL_VIOLATIONS=0` / `PREBURIAL_VERDICT PASS` |

## 4. QA 新增 Python 文件静态检查

| # | 命令原文（cwd=`repo/`） | EXIT | 读数 |
|---|---|---:|---|
| 15 | `python -m py_compile desktop/e2e/post-m6-b1/seed_fixture.py` | 0 | 无输出 |
| 16 | `ruff.exe check desktop/e2e/post-m6-b1/seed_fixture.py` | 0 | `All checks passed!` |
| 17 | `ruff.exe format --check --diff desktop/e2e/post-m6-b1/seed_fixture.py` | 0 | `1 file already formatted` |

## 5. 禁区核查

| # | 命令原文（cwd=`repo/`） | EXIT | 读数 |
|---|---|---:|---|
| 18 | `git status --porcelain -- video_workbench bili_scribe desktop/electron desktop/shared/ipc-contract.ts` | 0 | **空输出**（禁区零改动） |

## 6. 截图清单（全部实拍）

| 文件（`docs/screenshots/desktop-pro-b1/`） | 尺寸 | 字节 |
|---|---|---:|
| `b1-1920-capture.png` | 1920×1080 | 116228 |
| `b1-1920-palette.png` | 1920×1080 | 188653 |
| `b1-1920-library.png` | 1920×1080 | 228425 |
| `b1-1920-merge.png` | 1920×1080 | 139317 |
| `b1-1920-summary.png` | 1920×1080 | 154698 |
| `b1-matrix-studio-1280x800.png` | 1280×800 | 107293 |
| `b1-matrix-studio-1100x720.png` | 1100×720 | 104755 |
| `b1-matrix-ark-1280x800.png` | 1280×800 | 107174 |
| `b1-matrix-ark-1100x720.png` | 1100×720 | 104553 |
| `b1-matrix-exhibition-1280x800.png` | 1280×800 | 108655 |
| `b1-matrix-exhibition-1100x720.png` | 1100×720 | 106078 |

## 7. 问题修复实测映射

| 缺陷 | 实测断言 | 结果 |
|---|---|---|
| #1 命令面板关闭键 | `[data-testid="palette-close"]` 24×24、`aria-label`/`title`=`关闭命令面板`、`type=button`、1 个 X SVG；点击后面板节点消失 | PASS |
| #3 素材类型中文化 | 素材库详情 9 个 `.wb-status-pill` = 源文件/封面/音频/字幕/转录稿/总结/导出/代理视频/弹幕；无英文徽标、详情无裸 `summary` | PASS |
| #7 合并宽高框与直输 | 宽度/高度 `boundingBox.width=88`；直输 `input.value=1920/1080`（非「跟随源片」）；键入 1280+Enter 后显示 1280；ArrowUp/Down = 1280→1282→1280 | PASS |
| #10 采集链接与画质 | 链接框 (243..963) 与画质容器 (975..1123) 零相交、gap=12px、底边差 0px、画质字段宽 148px | PASS |
| #12 卡片层级/全屏 | 三皮肤 × 双视口：卡片 `backgroundColor` != 画布（studio `rgb(22,22,23)`→`rgb(30,30,32)`；ark `rgb(9,10,11)`→`rgb(17,19,21)`；exhibition `rgb(247,247,245)`→`rgb(255,255,255)`），`borderTopWidth=1px`；7 阶段 Tab 零省略、顶栏/阶段栏/7 页零横向滚动 | PASS |
| #B1-1R 素材库大小/创建时间列截断 | 最坏样本 `135.8 KB`（139059 B）/ `2026/12/2` 实际渲染：size `clientWidth/scrollWidth=88/88`、created `96/96`；注入旧窄列样式后 size `40/78`、created `48/85`（`clipped=true`） | PASS |

## 8. B1-1R 列截断复验（t6）

| 命令原文（cwd=`desktop/`） | EXIT | 读数 |
|---|---:|---|
| `node e2e/post-m6-b1/run.mjs` | 0 | `ok=60 red=0 blocked=0 console_errors=0 screenshots=11`；`sizeCell {text:"135.8 KB", clientWidth:88, scrollWidth:88, clipped:false}`；`createdCell {text:"2026/12/2", clientWidth:96, scrollWidth:96, clipped:false}`；牙齿 `size 40/78 clipped=true`、`created 48/85 clipped=true` |
| `NODE_OPTIONS="--require <repo>/desktop/e2e/post-m6-b1/electron-userdata-preload.cjs" WB_E2E_USER_DATA="<TEMP>/wb-m6-t6-profile" node e2e/m6/run.mjs` | 0 | `ok=74 red=0 blocked=0 console_errors=0 screenshots=15` / `[m6-e2e] VERDICT PASS`；`docs/screenshots/desktop-pro-m6/m6-E-stage-library.png` 中 `135.8 KB`、`2026/12/2` 完整显示（无省略号） |

## 9. 未验证边界

- `pytest tests/wb` 不在任务书 §2.4 的必需清单内。本轮附带运行：首轮 58 passed 后因机器上预置的 `repo/dist/VideoWorkbench/VideoWorkbench.exe`（PID 41796）被用例 `test_a_live_instance_is_caught_and_released` 判为占用而 FAIL（环境前置，不是产品失败）；关闭该进程后重跑至 79% 时被一个与本批次改动无关的真 UI 用例长时间阻塞，已终止。§2.4 要求的 M2–M6 全部门禁均已独立跑通。
- `node e2e/m6/run.mjs` 裸命令会被本机正在运行的 `release/win-unpacked/VideoWorkbench.exe` 单实例锁挡住（EXIT=2）；使用 `electron-userdata-preload.cjs` 隔离后同一测试 74 项全绿，详见 §2 第 11 行。
