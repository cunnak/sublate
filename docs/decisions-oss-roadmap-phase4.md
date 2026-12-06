# 决策档案：开源竞争与增长路线图 · 阶段 4（Phase 4 公开仓脱敏、双语门面、CI/CD 实跑与 `v1.0.0` 自用发版）

> 制定日期：2026-12-07  
> 协作模式：`grill` 两轮对齐（Q1–Q7 全部拍板，4 档深挖）+ 仓库现状一手实查校准  
> 前置依赖：Phase 0（`9601554`）、Phase 1（`4c811db`）、Phase 2（`27ca784`）与 Phase 3（`22c672e`，零依赖 `stdio` MCP Server + `SKILL.md` + 全站 1,374 键中英双语热切换 + 英文总结/Obsidian 导出，`rpc_baseline = 150`，`SCHEMA_VERSION = 8`）均已合入 `main`  
> 关联文档：[roadmap/00-overview.md](roadmap/00-overview.md) · [roadmap/phase-04-open-source-launch-and-seed-beta.md](roadmap/phase-04-open-source-launch-and-seed-beta.md) · [decisions-oss-roadmap-phase0.md](decisions-oss-roadmap-phase0.md) · [decisions-oss-roadmap-phase1.md](decisions-oss-roadmap-phase1.md) · [decisions-oss-roadmap-phase2.md](decisions-oss-roadmap-phase2.md) · [decisions-oss-roadmap-phase3.md](decisions-oss-roadmap-phase3.md) · [reports/2026-12-07-phase3-closure-report.md](reports/2026-12-07-phase3-closure-report.md)

---

## D0｜定位校准、前置核验与阶段范围收缩

1. **路线图旧稿实查校准（vs 12-01 原稿）**：
   - 远端 `origin` 已是独立仓库 `https://github.com/cunnak/videoworkbench.git`（当前 `main` 领先 `origin/main` 18 commits）；`bili_scribe/` 已通过 `.gitignore` 排除（0 个跟踪文件），上游以 submodule `third_party/bili-scribe` 指向公开仓 `https://github.com/cunnak/bili-scribe.git`（已核验 `LICENSE` 为 **MIT License**）。
   - 发布级 Windows 打包工作流 [build-windows.yml](../.github/workflows/build-windows.yml)、[SECURITY.md](../SECURITY.md) 与 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 已在 Phase 2–3 落地；本阶段补齐缺失的 **PR 轻量 CI**、**远端 `windows-latest` 实跑验证**、**应用图标接入**、**根目录中英双语门面** 与 **全仓隐私脱敏及防回流门禁**。
   - **范围战略收缩（Q3 = C, Q7 拍板）**：本阶段**聚焦把 `v1.0.0` 公开仓卫生、文档门面、自动发版流水线与纯净 Win11 虚拟机闭环打磨到可长期自用的生产标准**；**暂不做** 15s GIF / 60–90s 实操视频录制、5–10 人外部种子内测招募以及社区（V2EX / Show HN / Reddit / B 站 / 少数派）推广投放——上述推广与演示资产顺延至 `v1.0.0` 个人充分自用稳定后另行启动。
2. **前置安全核验结果（实测）**：
   - 全量 Git 历史核查：0 份 `config.yaml` / `workbench.json` / `key.bin` / `*.db` / `cookies.txt` / `.env` 曾入库；HEAD 扫描出的 `sk-*` 均为测试哨兵（`sk-LEAKTEST-*` / `sk-mock-*` / `sk-TOP-SECRET-*` 等），无真实密钥或 Cookie 泄漏。
   - 现存桌面图标资产核查：`video_workbench/resources/icon.ico` 已含完整多分辨率图层（`16 / 24 / 32 / 48 / 64 / 128 / 256`），`icon.png` 为 `256×256`，可直接接入 Electron 打包与窗口图标，无需重绘。
3. **全仓红线（零妥协）**：
   - 严禁修改 `bili_scribe/**`、6 份字节锁定提示词 `video_workbench/resources/prompts/*.txt` 及 vendored 锁定文件 `video_workbench/core/summary/{roles,summarizer}.py`、`video_workbench/infra/notecache.py`；
   - 保持 **MIT License**、打包产物零 GPL/AGPL 二进制、**零 TCP 端口监听**、渲染端严格 CSP `connect-src 'none'`、MCP 固定 12 工具且**零 `publish.*` 接口**；
   - 保持 `rpc_baseline = 150` 与 `SCHEMA_VERSION = 8` 冻结不变（本阶段功能冻结，只做工程卫生、图标、文档、CI 与发布闭环）。

---

## D1｜公开仓工作树瘦身、全仓脱敏与防回流门禁（Q1 = 1A+2A, Q5 = 1A+2A+3B）

### 1.1 工作树瘦身与测试副作用根治（Q1 = 1A, Q5 = 1A）

- **结论与理由**：
  1. **删除开发期调试日志目录**：移除 `desktop/tests/evidence/`（92 个文件 / 1.24 MB，占本仓超 80% 的本机路径与端口监听日志命中；实查 0 个代码或测试文件依赖该目录）。
  2. **删除历史验收截图并根治 `pytest` 写脏仓库（Q5 = 1A）**：
     - 移除 `docs/screenshots/`（195 张历史开发截图 / 22.24 MB）；
     - 将 4 条直接覆写 `docs/screenshots/**` 的 pytest UI 测试（`tests/wb/test_library_ia_ui.py`、`tests/wb/test_route_progress_and_onboard_ui.py`、`tests/wb/test_subtitle_export_ui.py`、`tests/wb/test_subtitle_optimize_ui.py`）统一切换为写入 `tmp_path`（对齐已采用 `tmp_path / "screenshots"` 的 `test_newtask_merge_outdir_ui.py`），彻底消除全量 `pytest` 后必须 `git restore -- docs/screenshots` 的历史包袱，并同步更新 `AGENTS.md` 对应条款。
  3. **不重写 Git 历史（Q1 = 2A）**：鉴于已实证全历史无真实凭据泄漏，保留完整提交链与既有 `v0.3.x–v0.5.0` tags，不执行 `git filter-repo` 或强推覆盖，确保 HEAD 及后续全部提交严格零敏感路径。

### 1.2 产品码、测试与文档脱敏清零（Q1 = 1A, Q5 = 2A+3B）

- **结论与理由**：
  1. **修复产品码硬编码路径**：`desktop/electron/main.ts` 移除硬编码本机路径的 `DEFAULT_PYTHON`，改为按「`WB_PYTHON` 环境变量 → 仓库同级 `.venv/Scripts/python.exe` → PATH `python`」顺序动态解析（保持打包态优先走 `resources/sidecar/VideoWorkbenchSidecar.exe` 不变）。
  2. **清理示例、脚本、测试与文档中的个人与内部工具引用**：
     - 全面脱敏 `config.wb.example.yaml`、`desktop/README.md`、`scripts/verify_cover_fix.py`、相关 `desktop/e2e/**`、`tests/wb/**`、`AGENTS.md` 以及全部 `docs/decisions-*.md`、`docs/plan-*.md`、`docs/roadmap/**`、`docs/reports/**` 中的本机用户名、绝对用户目录、`videoworkbench（dsh）` 目录名、`workbuddy`、`niugit` 与私有本机网关说明；
     - 保留历史 `docs/decisions-*.md` 与 `docs/plan-*.md` 原路径不动（Q5 = 3B），保证源码中 9 处既有文档路径注释继续有效。
  3. **旧 pywebview 壳 `magpie` 处置（Q5 = 2A）**：
     - 文档、`config.wb.example.yaml` 与 `video_workbench/` 后端注释中清零 `magpie` / `workbuddy` 引用；
     - 不改动旧 pywebview 壳 `video_workbench/web/js/pages/settings.js`（旧壳仅作开发回退，不进入 Electron 发行包），避免对旧前端单测制造无收益回归风险。

### 1.3 新增机械防回流门禁：`scripts/scan_privacy.py`（Q6 = A）

- **结论与理由**：
  - 新增 `scripts/scan_privacy.py`（配套单元测试 `tests/wb/test_privacy_scanner.py`），基于 `git -c core.quotepath=false ls-files -z` 扫描全仓跟踪文本文件，阻断以下模式再次回流：
    - 开发者本机用户名与内部工作区目录名；
    - 非占位符的 Windows/macOS/Linux 个人绝对路径（允许明确占位符如 `<USER_HOME>`、`C:\Users\demo`、`C:\Users\example`、`C:\Users\me`、`C:\Users\x`）；
    - 私有中转网关与内部工具标识（`workbuddy`、`niugit`、`127.0.0.1:7897` 等，按需精确豁免合法测试夹具）；
    - 真实密钥前缀模式（显式放行带 `mock`/`LEAKTEST`/`SENTINEL`/`TOP-SECRET`/`NESTED-SECRET`/`abcdef`/`demo`/`example` 等测试哨兵字样）。
  - 接入新 PR CI（`.github/workflows/ci.yml`）与发布 CI（`.github/workflows/build-windows.yml`），输出机器可读判定行 `PRIVACY_VIOLATIONS=0 PASS`。

---

## D2｜开源双语门面、开发者文档拆分与社区治理（Q5 = 3B, Q7 范围校准）

- **结论与理由**：
  1. **根目录双语产品主页**：
     - 新增根 `README.md`（英文主门面）与 `README.zh-CN.md`（中文同步版，顶部双向语言切换链接）：
       - **3 秒看懂定位**：`Local-first AI Video Workbench for Deep Creators`（MIT、零订阅、零 TCP 端口监听、内置 LGPL FFmpeg、BYOK / 本地 Ollama）；
       - **核心工作流与能力矩阵**：B 站 / YouTube / 本地素材 → 本地 faster-whisper 转录 → 字幕精修与双语翻译 → 多版本 AI 总结与 Obsidian 带图笔记包 → 源时间轴粗剪与 5 通道 NLE 交接（FCPXML / OTIO / Premiere XML / 降级包 / 剪映 5.9.x）→ 合并与 B 站三关人工确认草稿；
       - **诚实定位对比表**：客观区分 VideoWorkbench 与短视频切片工厂 / 笔记工具 / 云端 SaaS 的适用边界；
       - **3 分钟快速上手（下载安装 / 便携版）+ CLI & MCP Agent 接入代码块**（指向 `skills/videoworkbench/SKILL.md` 与设置页一键复制）；
       - **历史溯源与合规声明**：显式鸣谢上游 `bili-scribe`（MIT）、说明独立配置/数据库隔离与 `THIRD_PARTY_NOTICES.md` / `SECURITY.md`。
     - 按 Q7 拍板：暂不强塞占位空图或粗制 GIF，首屏保持干净克制的排版与架构/流程示意，留出后续补挂 15s GIF 与实操视频的清晰位置。
  2. **原 `README-VideoWorkbench.md` 拆分**：
     - 拆分为面向开发者与贡献者的 `docs/architecture.md`（Electron + Named Pipe + Python Sidecar + MCP + 字节锁边界 + 目录图）与 `docs/development.md`（源码环境搭建、测试/Lint/静态门禁、打包与验收命令），同步更新全仓内指向 `README-VideoWorkbench.md` 的链接后移除旧文件。
  3. **社区治理模板**：
     - 新增根目录 `CONTRIBUTING.md`（含开发环境、红线清单、`ruff` / `pytest` / `typecheck` / `scan_privacy` 必跑门禁与 PR 规范）；
     - 新增 `.github/ISSUE_TEMPLATE/bug_report.yml`、`feature_request.yml` 与 `config.yml`（中英文双语字段，要求提供版本、Windows 版本、脱敏日志、模型配置与错误码，提醒勿贴真实 API Key / `key.bin`）。

---

## D3｜应用图标补齐、CI/CD 补全与签名策略（Q2 = 2A, Q6 = A）

### 3.1 应用与安装器正式图标补齐（Q6 = A）

- **结论与理由**：
  - 将已核验的 `256×256` 多分辨率 `video_workbench/resources/icon.ico` 复制到 `desktop/build/icon.ico`（同步保留 PNG 资产供运行期窗口/托盘图标使用）；
  - 在 `desktop/electron-builder.yml` 中显式配置 `win.icon: build/icon.ico` 与 `nsis.installerIcon` / `nsis.uninstallerIcon` / `nsis.installerHeaderIcon`；
  - 在 Electron 主进程（`desktop/electron/main.ts` 及托盘模块）为 `BrowserWindow` 与托盘绑定正式图标；
  - 在 `scripts/accept_desktop_package.py` 与 `.github/workflows/build-windows.yml` 前置检查中补齐 `desktop/build/icon.ico` 在位校验。

### 3.2 轻量 PR CI 与远端发布流水线预演（Q2 = 2A, Q6 = A）

- **结论与理由**：
  1. **新增 `.github/workflows/ci.yml`**（触发：`pull_request`、`push` 至 `main`、`workflow_dispatch`，`runs-on: windows-latest`）：
     - 检出含 `submodules: recursive`，运行 `scripts/link_bili_scribe.py`；
     - 校验 `git config --system --get core.autocrlf` 与 Python / Node 依赖安装；
     - 执行快速与全量质量门：`ruff check .`、`ruff format --check --diff .`、`scripts/scan_privacy.py`、`desktop` `npm run typecheck` + `npm run build`、`scan_bare_cjk.py`（渲染层棘轮 + `--electron` 硬零）、`scan_preburial.py`、`check_colors.py`、`pytest tests/wb -q`（按 runner 实测确认 Playwright Chromium 安装策略，避免静默跳过或假红）。
  2. **升级并真机预演 `.github/workflows/build-windows.yml`**：
     - 补齐 `scripts/scan_privacy.py` 与 `desktop/build/icon.ico` 前置检查；
     - 在正式打 `v1.0.0` Tag 前，必须先 push 到远端并通过 `workflow_dispatch` 在 GitHub 托管 `windows-latest` 上真跑通一轮 `build-windows.yml` 与 `ci.yml`，修复托管环境差异后再打正式 Tag。
  3. **代码签名策略（Q2 = 2A）**：
     - `v1.0.0` 维持 [SECURITY.md](../SECURITY.md) 已公开口径：不购买商业签名证书、不阻塞于 SignPath 审核，以 GitHub Actions 公开可追溯构建 + `SHA256SUMS.txt` 提供校验信任链。

---

## D4｜实施分片方案（S1–S3）与版本推进（Q3 = C, Q7 拍板）

按 3 个独立可验证切片推进（沿用 DSH 协作 + AGY 独立审查打回节奏，工作分支 `feat/oss-phase4`）：

- **S1（公开仓瘦身 + 全仓脱敏清零 + 隐私扫描门禁 + 桌面正式图标）**：
  - 修复 `desktop/electron/main.ts` `DEFAULT_PYTHON` 动态解析；
  - 删除 `desktop/tests/evidence/`（92 文件）与 `docs/screenshots/`（195 张），将 4 条覆写截图的 pytest UI 测试改为写 `tmp_path`；
  - 全面脱敏 `config.wb.example.yaml`、脚本、测试、`AGENTS.md` 与 `docs/**`（保持 `docs/decisions-*.md` / `docs/plan-*.md` 原路径，不动旧 pywebview `settings.js`）；
  - 落地 `scripts/scan_privacy.py` + `tests/wb/test_privacy_scanner.py`；
  - 接入 `desktop/build/icon.ico` 至 `desktop/electron-builder.yml`、`BrowserWindow`/托盘与打包验收脚本。
- **S2（双语根 README + 开发者文档拆分 + 社区治理模板 + PR CI + 远端 Actions 预演）**：
  - 新增 `README.md`、`README.zh-CN.md`、`CONTRIBUTING.md`、`.github/ISSUE_TEMPLATE/{bug_report.yml,feature_request.yml,config.yml}`；
  - 将 `README-VideoWorkbench.md` 拆分为 `docs/architecture.md` + `docs/development.md` 并更新仓内引用后移除旧文件；
  - 新增 `.github/workflows/ci.yml` 并升级 `.github/workflows/build-windows.yml`；
  - 推送至远端并在 GitHub Actions 真跑通 `ci.yml` 与 `build-windows.yml`（`workflow_dispatch` 预演）。
- **S3（升版 `1.0.0` + 远端 Release 正式发布 + 纯净 Win11 VM 终验 + Phase 4 收口）**：
  - 版本号唯一真源升至 `1.0.0`（`video_workbench/__init__.py`、`desktop/package.json`、`desktop/package-lock.json`），宿主机跑通全量工程门禁；
  - 合入 `main`、推送并打 `v1.0.0` Tag，由 GitHub Actions 自动产出并发布 `VideoWorkbench v1.0.0` GitHub Release（NSIS 安装包 + 便携 ZIP + `SHA256SUMS.txt`）；
  - 从 GitHub Release 直接下载 `v1.0.0` 产物至 VirtualBox 纯净 Win11 虚拟机复测（`SHA256SUMS.txt` 校验 + 桌面图标确认 + `en-US` 首启/热切换 + 冻结态 `videoworkbench-mcp.cmd` 独立 `stdio` 闭环 + 零 TCP + 无 `~/.bili-scribe/`）；
  - 产出脱敏收口报告 `docs/reports/2026-12-XX-phase4-closure-report.md`，更新路线图 DoD 状态并正式交付自用。

---

## D5｜阶段 4 验收门禁（Definition of Done · 自用首发版）

打 `v1.0.0` 并宣布 Phase 4 完成前，必须全部实测绿灯：

1. **全仓零隐私泄漏与瘦身门禁**：
   - `scripts/scan_privacy.py` 返回 `PRIVACY_VIOLATIONS=0 PASS`；
   - `desktop/tests/evidence/` 与 `docs/screenshots/` 已清零，跑完全量 `pytest tests/wb -q` 后 `git status --porcelain` 保持干净（不再覆写仓库内 PNG）。
2. **双语门面、治理文档与正式图标门禁**：
   - 根目录 `README.md`、`README.zh-CN.md`、`CONTRIBUTING.md`、`SECURITY.md`、`THIRD_PARTY_NOTICES.md`、`LICENSE` 及 `.github/ISSUE_TEMPLATE/*`、`docs/architecture.md`、`docs/development.md` 齐备且内部链接 0 失效；
   - `desktop/build/icon.ico`（256×256 多分辨率）已接入安装器与可执行文件，`accept_desktop_package.py` 校验通过。
3. **GitHub Actions 双工作流远端全绿**：
   - `.github/workflows/ci.yml` 在远端 `windows-latest` 全绿；
   - `.github/workflows/build-windows.yml` 在远端 `windows-latest` 实跑通过，并由 `v1.0.0` Tag 自动创建/附带 NSIS 安装包 + 便携 ZIP + `SHA256SUMS.txt` 至 GitHub Release。
4. **纯净 Win11 虚拟机 `v1.0.0` 终验（承接 Phase 3 延后项）**：
   - 使用 GitHub Release 下载的 `v1.0.0` NSIS 安装包与便携 ZIP，在无 Python / 无 Node / 无全局 FFmpeg / 无 `~/.bili-scribe/` 的纯净 Win11 虚拟机跑通：SHA256 核验、桌面正式图标、英文首启/双语热切换、冻结态 `videoworkbench-mcp.cmd` 独立 `stdio` 闭环、零 TCP 端口监听、零 `~/.bili-scribe/` 创建。
5. **全仓工程回归与不可变资产守卫**：
   - `pytest tests/wb -q`、`ruff check .`、`ruff format --check --diff .`、`desktop` `typecheck` / `build` / `smoke`、`scan_bare_cjk`、`scan_preburial`、`check_colors`、`gpl_scan.py` 全绿；
   - `bili_scribe/**`、6 份 `video_workbench/resources/prompts/*.txt`、`video_workbench/core/summary/{roles,summarizer}.py`、`video_workbench/infra/notecache.py` 均为 `0` 字节改动；`rpc_baseline == 150`、`SCHEMA_VERSION == 8`。

---

## D6｜显式顺延项（待 `v1.0.0` 个人自用稳定后启动）

按 Q7 拍板，以下原路线图推广与外部内测项**不作为 Phase 4 阻塞项**，留待 `v1.0.0` 日常自用排雷后再单开推广波次：
- 15 秒首屏英文 GIF 与 60–90 秒中英文实操演示视频（采用 CC-BY 公开技术演讲 + 自有/授权长视频样本）；
- 5–10 人外部种子内测与分波次社区推广（Wave 1：V2EX / 小圈子；Wave 2：Show HN / Reddit / Awesome-MCP / B 站 / 少数派）；
- SignPath 免费开源代码签名申请。
