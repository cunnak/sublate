# Phase 3 收口报告（S1–S4 · 零依赖 MCP Server + Agent Skill + 全站双语终验通过版）

## 0. 报告头

- 日期：2026-12-07
- 阶段：Phase 3（S1–S4：零依赖 `stdio` MCP Server + Sidecar `--mcp` + `SKILL.md` + `zh-CN`/`en-US` 全站热切换 + 英文总结/Obsidian 导出适配器 + 发行打包与冻结态 MCP 闭环终验）
- 仓库 / 分支：`repo` · `feat/oss-phase3`（基线 `main` @ `f7456c8`，切片提交 `ba99824` [S1]、`ed49842` [S2]、`756c4b6` [S3] + S4 改动）
- 依据：`docs/decisions-oss-roadmap-phase3.md`（Q1–Q7 全锁）、`docs/roadmap/phase-03-mcp-agent-and-i18n.md` §6、`docs/reports/2026-12-06-phase2-closure-report.md`
- 报告状态：**终验通过版（Q1–Q7 与 §6 DoD 全绿）**。宿主机无沙箱全仓门禁（`pytest tests/wb -q` 3,184 passed + 补跑 `test_build_preflight_live_process.py` 4/4 passed、`accept_desktop_package.py --no-build` 121/121、便携 ZIP 独立 `--package-probe` 25/25 + `probe_frozen_mcp.py` 30/30、双视口 `1440×900` 与 `1100×760` `en-US` E2E 均 39/39、`npm run smoke`、`s2-onboard-ui-checks.mjs`、全量静态扫描与不可变资产 0 diff）全部通过，路线图 §6 DoD 复选框已同步勾选。
- 脱敏口径：正文仅写仓库内相对路径与 `<USER_HOME>` / `<APPDATA>` / `<LOCALAPPDATA>`；零真实用户名、零盘符、零本地文件 URI 绝对路径。

---

## 1. Phase 3 §6 DoD 验收汇总

| # | Definition of Done（`docs/roadmap/phase-03-mcp-agent-and-i18n.md` §6，按 `decisions-oss-roadmap-phase3.md` 口径校准） | 状态 | 实测证据 / 命令原文 |
|---|---|---|---|
| DoD-1 | 通过 `stdio` 启动 `videoworkbench-mcp`（冻结态 `VideoWorkbenchSidecar.exe --mcp` 与 `resources/videoworkbench-mcp.cmd` 双形态），跑通「读取信息 → 入库 → 导出 NLE 与 Obsidian Markdown 笔记」闭环，且零 TCP 端口监听、零孤儿进程 | **PASS** | `python scripts/accept_desktop_package.py --no-build`（121/121 PASS）与便携 ZIP 独立解压 `python scripts/probe_frozen_mcp.py --resources <zip>/resources`（30/30 PASS）：移除 `WB_BUNDLED_FFMPEG_DIR` 下 `ffmpeg_source==bundled`、`language==en-US`、`ingest_video` → `extract_clips` → `export_nle(fcpxml)`（844 B / 804 B）→ `export_markdown_note`（360 B）、运行期 0 TCP 监听、stdin EOF 后 `rc=0` 且 0 孤儿；源码态单测 `pytest tests/wb/test_mcp_server.py` 覆盖 `transcribe_video` / `summarize_video` / `wait_seconds` / `notifications/progress` 与 stdin EOF 取消在途任务 |
| DoD-2 | MCP 工具列表中**不存在**任何绕过人工确认直发 B 站社区的接口（零 `publish.*` 机械锁） | **PASS** | `tools/list` 固定 12 工具（`get_workbench_info`、`list_projects`、`get_project`、`ingest_video`、`transcribe_video`、`summarize_video`、`extract_clips`、`export_subtitle`、`export_nle`、`export_markdown_note`、`get_job_status`、`cancel_job`），`test_mcp_server.py` 与冻结态双腿探针均机械断言 `len == 12` 且 0 个名称含 `publish`；设置页 MCP 卡片 JSON 同步断言 0 `publish` |
| DoD-3 | 桌面端切为 `en-US`，双视口（`1440×900` / `1100×760`）遍历全部 6 个工作区（按 Post-M6 D17.1 校准，含 *Publish to Bilibili* 子视图）、设置页 7 页签、首启向导、Dockview 页签与命令面板，零未翻译中文残余、零文本溢出截断或布局错位 | **PASS** | `node desktop/e2e/phase3/s3-i18n-and-mcp-ui.mjs --viewport 1440x900` 与 `--viewport 1100x760` 均 **`S3_E2E_OK=39 RED=0` (`PASS`)**；人工逐张核查 20 张双视口实拍图，首轮 `de-slop` 审查发现的 5 处缺陷（模型页 10 处后端中文漏字、导出队列按钮裁切、顶栏/子视图折行、向导侧栏省略号截断、MCP 卡片重复提示行）已全部打回修净并复拍确认 |
| DoD-4 | 校验 `git diff` 确认 6 份 `video_workbench/resources/prompts/*.txt`（以及 `bili_scribe/**` 与 vendored 锁定文件）字节哈希零变动 | **PASS** | `git diff main..HEAD` 与工作区 diff 核验 `bili_scribe/**`、`video_workbench/resources/prompts/*.txt`、`video_workbench/core/summary/{roles,summarizer}.py`、`video_workbench/infra/notecache.py` 均为 `0` 字节改动；英文总结通过合法适配器层 `video_workbench/core/summarizer.py:SummaryLLM.chat()` 注入，`test_summary_drift.py` / `test_summary_parity.py` / `test_summary_prompt_source.py` 全绿 |

---

## 2. 分切片交付清单（S1–S4）

### S1（`ba99824`）：零依赖 `stdio` MCP Server + Sidecar `--mcp` + 底层加固 + Agent Skill
- 纯 Python 标准库 JSON-RPC 2.0 `stdio` 服务端 `video_workbench/mcp_server.py`（12 工具、异步默认 `wait_seconds=0..120` 超时不断任务、`notifications/progress` 0..100 进度推送、冷启动 `next_action` 指引、stdin EOF / SIGTERM 取消本进程在途任务并回收子进程）。
- `video_workbench/sidecar_entry.py` 冻结态 `_bind_mcp_stdio()` 恢复 fd 0/1/2 并先于 `_ensure_streams()` 分派 `--mcp`；`video_workbench/infra/ffmpeg.py` 冻结态自动探测同级 `../ffmpeg/bin`；`video_workbench/infra/db.py` 补齐 `PRAGMA busy_timeout = 5000`。
- 新增 `.mcp.json`、`skills/videoworkbench/SKILL.md`、`desktop/resources-extra/videoworkbench-mcp.cmd`、`video_workbench_sidecar.spec` `hiddenimports` 与 `tests/wb/test_mcp_server.py`。

### S2（`ed49842`）：语言单一真源 + 英文总结/Obsidian 导出 + 后端语义码
- `video_workbench/config.py` & `app/service.py`：确立 `app.language`（`zh-CN | en-US`）与 `desktop.language` 双向镜像；纯净首启按 OS 系统语言初选（支持 `WB_DEFAULT_LANGUAGE` 注入），英文初选自动配置英文优先字幕语言与翻译目标。
- `LlmConfig.summary_language`（`follow_ui | source | zh-CN | en-US`，默认 `follow_ui`）；`core/summarizer.py:SummaryLLM.chat()` 合法适配器边界注入英文输出协议（中文路径逐字节不变）；`core/note_export.py` Obsidian 导出章节标题双语化。
- `core/onboard.py`、`app/jobs.py`、`app/service.py`、`app/sidecar.py`、`infra/repo.py` 补齐 additive `title_code` / `detail_code` / `hint_code` / `stage_code` / `configured_hint_code` / `msg_code` 及参数，新增 `tests/wb/test_i18n_backend_and_summary_lang.py`。

### S3（`756c4b6`）：全站 1,374 键强类型双语 + 实时热切换 + 主进程 i18n + 设置页 MCP 卡片
- `desktop/src/i18n/`：升级 `useSyncExternalStore` 响应式运行时；`zh-CN.ts`（1,374 键）+ 模块化强类型 `en-US.ts: Record<I18nKey, string>`（`en-US-shell.ts` + `en-US-pages.ts` + `en-US-phase3.ts`，0 漏键、0 占位符错配）；新增 `semantics.ts` 统一消费 S2 语义码与 ASR 模型/默认服务商本地化。
- `desktop/electron/`：新增 `electron/i18n.ts` 清零主进程全部生产裸中文；`sidecar-client.ts` + `shell-ipc.ts` + `preload.ts` + `rpc.ts` 改为结构化错误信封，跨 Electron IPC 完整保留 `code`/`detail`/`retryable`/`msg_code`/`msg_params`；暴露只读 `shell.setLocale` 与 `shell.getMcpConfigInfo`。
- `SettingsPage.tsx` + `McpIntegrationCard.tsx` + `OnboardPage.tsx`：外观页语言切换、向导顶栏一键中英热切换、模型页 `llm.summary_language` 下拉、MCP Agent 一键复制 JSON 卡片；清零 `NleDeliveryPanel.tsx`（4 处）与 `ProjectCapsule.tsx`（1 处）裸中文，扩展 `scan_bare_cjk.py --electron` 门禁；新增 `desktop/e2e/phase3/s3-i18n-and-mcp-ui.mjs`。

### S4（当前工作树）：发行打包集成 + 冻结态 MCP 闭环 + 文档与收口
- `desktop/electron-builder.yml` 通过 `extraResources` 将 `resources-extra/videoworkbench-mcp.cmd` 挂载到 `<install>/resources/videoworkbench-mcp.cmd`（与 `resources/sidecar/` 同级）；同步补强 `.github/workflows/build-windows.yml`（前置校验 `.cmd` + CI `scan_bare_cjk.py --electron`）与 `scripts/build_desktop_release.py`（preflight + accept 字节核验）。
- 新建 `scripts/probe_frozen_mcp.py` 并接入 `scripts/accept_desktop_package.py`（双腿冻结态 MCP 闭环探针 + 独立 CLI 支持便携 ZIP 复跑）。
- 更新 `README-VideoWorkbench.md`（`app.language`、`llm.summary_language` 与「MCP 接入（AI Agent）」小节）。

---

## 3. 发行产物与体积实测账（S4 重打）

| 产物 / 项 | 实测字节 / 大小 | SHA256 / 校验结论 |
|---|---|---|
| `win-unpacked` 主树 | 980,973,011 B（981.0 MB，1,909 文件） | `gpl_scan.py` 0 命中；`locales` 仅剩 `en-US.pak` + `zh-CN.pak`（1.2 MB） |
| `resources/app.asar` | 16,784,313 B（16.8 MB） | `smoke-runner.js` 已剔除、`node_modules` 0 命中、5 份 woff2 在位 |
| `resources/sidecar` | 362,867,495 B（362.9 MB，1,882 文件） | 含 `video_workbench.mcp_server`、`cv2.pyd` 在位、6 份提示词与 `demo_intro.mp4` 字节一致、0 GPL |
| `resources/ffmpeg` | 276,579,328 B（276.6 MB，2 文件） | LGPL `ffmpeg.exe` + `ffprobe.exe` 三面合规探针通过 |
| `resources/videoworkbench-mcp.cmd` | 473 B | 与 `desktop/resources-extra/videoworkbench-mcp.cmd` 原始字节 100% 一致 |
| NSIS 安装包 (`VideoWorkbench-Setup-0.5.0-win-x64.exe`) | 325,145,166 B（325.1 MB） | `21346fd0c3e9938c6e642912fd9c0a76e39d846e123fc2a3cb039eec01d37ec3` |
| 便携 ZIP (`VideoWorkbench-0.5.0-win-x64-portable.zip`) | 411,558,672 B（411.6 MB） | `c9aa49ec7f5bc5f4c388d1b1ecf3e7d3bbc9f95c467df253ff730c58b25a5691`；独立解压 `--package-probe` 25/25 + `probe_frozen_mcp.py` 30/30 PASS |

---

## 4. 全仓工程门禁总表（宿主机无沙箱实测）

| 编号 | 门禁项 | 命令原文 | 实测读数 | 结论 |
|---|---|---|---|---|
| G01 | 全量 Python 测试 | `python -m pytest tests/wb -q`（单进程串行）+ 关旧实例补跑 `test_build_preflight_live_process.py` | 3,184 passed / 2 skipped（18m21s）+ 补跑 4 passed（0.43s），全仓有效用例全绿；跑完已 `git restore -- docs/screenshots` | **PASS** |
| G02 | Python Lint（Phase 3 改动集） | `ruff check scripts/build_desktop_release.py scripts/accept_desktop_package.py scripts/probe_frozen_mcp.py`（及 S1/S2 改动文件） | 0 errors | **PASS** |
| G03 | TypeScript 类型与构建 | `cd desktop && npm run typecheck && npm run build` | `tsc --noEmit` 0 报错（`Record<I18nKey, string>` 1,374 键全覆盖），`vite built in 560ms` | **PASS** |
| G04 | 设计令牌颜色守卫 | `python scripts/check_colors.py --root desktop/src` & `--root desktop/electron` | 0 硬编码颜色命中 | **PASS** |
| G05 | 预埋五面扫描 | `python desktop/e2e/m6/scan_preburial.py --root desktop` | `files_scanned=109`, `i18n_keys=1374`, `p1_missing=0`, `PREBURIAL_VIOLATIONS=0` | **PASS** |
| G06 | 裸中文棘轮（渲染层 + 主进程 + 自测） | `scan_bare_cjk.py --root desktop` / `--electron` / `scan_bare_cjk_selftest.py` | src `TOTAL=91 BASELINE=91`（生产代码 0，仅剩内部 `Showcase`/`M2AcceptancePanel`）；electron `14 files / hits=0`；自测 `21/21` | **PASS** |
| G07 | Electron 冒烟 | `cd desktop && npm run smoke` | exit `0`，零 TCP 监听，隔离配置已清理 | **PASS** |
| G08 | Phase 2 首启回归 | `node desktop/e2e/phase2/s2-onboard-ui-checks.mjs` | exit `0` | **PASS** |
| G09 | Phase 3 双语 + MCP UI E2E（1440px） | `node desktop/e2e/phase3/s3-i18n-and-mcp-ui.mjs --viewport 1440x900` | `S3_E2E_OK=39 RED=0` (`PASS`) | **PASS** |
| G10 | Phase 3 双语 + MCP UI E2E（1100px 窄屏） | `node desktop/e2e/phase3/s3-i18n-and-mcp-ui.mjs --viewport 1100x760` | `S3_E2E_OK=39 RED=0` (`PASS`) | **PASS** |
| G11 | 发行打包全流程 | `python scripts/build_desktop_release.py` | exit `0`，LGPL FFmpeg / Sidecar / NSIS / ZIP / `.cmd` / `SHA256SUMS.txt` 全通过 | **PASS** |
| G12 | 打包态综合验收（含冻结态双腿 MCP） | `python scripts/accept_desktop_package.py --no-build` | **`121/121 PASS`**（`VERDICT PASS`, exit `0`），6 份用户配置 SHA256 不变、`~/.bili-scribe` 0 污染 | **PASS** |
| G13 | 便携 ZIP 独立解压验收 | 解压 ZIP 后实跑 `VideoWorkbench.exe --package-probe` + `scripts/probe_frozen_mcp.py` | `--package-probe` `25/25 PASS` + `probe_frozen_mcp.py` `30/30 PASS` | **PASS** |
| G14 | RPC 基线与数据库 Schema 冻结 | 核验 `tests/wb/rpc_baseline.txt` 与 `wbdb.SCHEMA_VERSION` | `150` 条不变 / `SCHEMA_VERSION = 8` 不变 | **PASS** |
| G15 | 不可变资产零变动 | `git diff main..HEAD` 核对 `bili_scribe/**`、6 份 `prompts/*.txt`、`core/summary/{roles,summarizer}.py`、`infra/notecache.py` | `0` 字节差异 | **PASS** |

---

## 5. 诚实未覆盖边界与环境运维记录

1. **纯净 Windows 11 虚拟机复测延后至 Phase 4 `v1.0.0` 发版关口**：按 `docs/decisions-oss-roadmap-phase3.md` Q7 拍板，Phase 3 终验以宿主机无沙箱全套打包 + 冻结态 `--mcp` 闭环 + 便携 ZIP 独立解压 + 双视口 `en-US` E2E/截图收口，完整纯净 VM 复测留到 Phase 4 `v1.0.0` 首发前与根 README / 演示资产一并执行。
2. **冻结态 MCP 探针未调真实联网 LLM / 真实 Whisper 大模型下载**：`probe_frozen_mcp.py` 在离线隔离环境下覆盖了 `summarize_video` 冷启动 `next_action`、真实 `ingest_video` + `extract_clips` + `export_nle(fcpxml)` 与写入测试总结后的 `export_markdown_note`；带真实模型/LLM 英文输出协议的回归由 `tests/wb/test_mcp_server.py` 与 `tests/wb/test_i18n_backend_and_summary_lang.py` 锁定。
3. **带数据态多阶段截图覆盖边界**：`s3-i18n-and-mcp-ui.mjs` 在全新空素材库下完成全站零中文扫查；带真实项目选中态的 `Project Summary` 角色下拉与运行中 `JobsPanel` 阶段文案已由单元测试与语义码单测锁定，建议在 Phase 4 制作英文演示素材截图时顺带实拍。
4. **Windows 本地打包与 DSH 沙箱 ACL 运维坑（实测记录）**：若在同一工作区使用过 DSH `workspace-write` 沙箱，目录可能继承 `Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)`，导致随后在仓内新建的 PyInstaller / Electron `.exe` 启动报 `0xC0000142`（`STATUS_DLL_INIT_FAILED`）。本地打包前对 `desktop/sidecar` 与 `desktop/release` 恢复 `Medium` 完整性标签（`icacls ... /setintegritylevel "(OI)(CI)M" /T`），或在无沙箱标签的干净目录打包即可彻底规避。

---

## 6. 结论与下一步

Phase 3（S1–S4）全部交付与门禁均已闭环通过，准备提交 S4 改动并将 `feat/oss-phase3` 合入 `main`，随后进入 **Phase 4（门面重塑、双语根 `README.md`、演示 GIF/视频、种子内测与 `v1.0.0` 首发）**。
