# Phase 4：开源门面重塑、种子内测与 `v1.0.0` 公开首发

- 所属阶段：Phase 4 / 5（`v1.0.0` 公开首发关口）
- 上游总览：[00-overview.md](00-overview.md)
- 前置依赖：Phase 1–3 全部完成并通过验收

---

## 1. 阶段定位与背景

软件做好不等于在 GitHub 上能活下来。现在仓库处于内部研发视角：根目录下没有面向外部访客的 `README.md`，文档里混杂着本机绝对路径和协作流水账，也没有经过 5–10 个真实陌生创作者在各自电脑上的检验。

Phase 4 决定第一次公开亮相的转化率：**先做 1–2 周小规模种子内测排干真机盲区，再重写双语高转化门面与演示视频，最后打 Tag 发 `v1.0.0` Release 并做精准社区冷启动投放。**

---

## 2. 前置条件与进入门槛

- Phase 1（NLE 交接 + Obsidian 导出）、Phase 2（一键安装器 + 零摩擦首启）、Phase 3（MCP + 中英双语）全部完成。
- 全部后端 `pytest`、前端测试、色值/协议检查与安装包冷启动验收全绿。

---

## 3. 本阶段核心交付范围（Concrete Deliverables）

### 3.1 公开仓工程卫生、脱敏与自动化发版流水线
- **涉及模块**：仓库根目录、`docs/`、`.github/workflows/`、`.github/ISSUE_TEMPLATE/`。
- **目标动作**：
  - **隐私与内部噪音清理**：扫描全仓清理个人本机绝对路径（如 `<USER_HOME>\...`）、私有网关/账号引用；将内部多智能体施工流水账与阶段验收文档收归或拆离公开主分支，保持公开仓库清爽专业。
  - **社区治理基建**：补齐 `CONTRIBUTING.md`、`SECURITY.md`、中英文 Bug / Feature Request Issue 模板（强制附系统版本、日志脱敏说明、所选模型与错误码，降低后续排查税）。
  - **GitHub Actions CI/CD**：配置自动化工作流——PR 自动跑测试与构建校验；推送 `v*.*.*` Tag 自动构建 Windows 安装器、生成 `SHA256SUMS.txt` 并发布 GitHub Release（严格不依赖不可复现的本机手动上传）。

### 3.2 重塑高转化门面：`README.md`（英）+ `README.zh-CN.md`（中）+ 演示资产
- **涉及模块**：根目录 `README.md`、`README.zh-CN.md`、`docs/` 下演示动图与架构索引。
- **目标动作**：
  - 原 `README-VideoWorkbench.md` 拆分为面向开发者的 `docs/architecture.md` 与 `docs/development.md`；根目录正式立起中英双语产品主页：
    1. **首屏 3 秒看懂**：Logo + 一句话定位 + Download / Star / License / MCP 徽章 + **15 秒无废话高清 GIF**（演示粘贴 1 条长视频链接 → 同时生成带截图 Obsidian 笔记 + 双语字幕 + 导入达芬奇时间轴）。
    2. **为什么选 VideoWorkbench**：直白展示「对比 `AutoClip` / `OpusClip` / `BiliNote` / `Descript` / 剪映」的诚实定位表（不贬低对手，只讲清楚我们解决“长视频深度加工 + 专业 NLE 交接”的不可替代性）。
    3. **3 分钟上手 + CLI & MCP 代码块**：复制粘贴即跑。
    4. **显式鸣谢与边界说明**：说明与上游 `bili-scribe` 的历史渊源、MIT 与字体第三方声明（`MiSans` / `Geist`）。
  - 额外录制 1 条 **60–90 秒无废话实操视频**（无音乐轰炸、直击痛点演示），供 B 站、YouTube 与社区发帖嵌入。

### 3.3 小规模种子内测（5–10 人，1–2 周）
- **目标动作**：
  - 邀请 5–10 位真实目标用户（深度 B 站知识区 UP 主、播客剪辑师、YouTube 拆解创作者、本地 AI 折腾玩家），只发安装包链接和简短引导，**不手把手现场教**，观察他们前 10 分钟会卡在哪里。
  - 重点收集 4 类反馈并做 1 轮快速收口修复：安装包拦截/报错、模型/代理配置卡顿、时间轴与切片操作反直觉点、各 NLE 导入真实表现。

### 3.4 `v1.0.0` 正式发布与分波次社区投放
- **目标动作**：
  - 确定无阻断级 Bug 后正式打 `v1.0.0` Tag 并发布 GitHub Release（附带完整更新日志与校验值）。
  - **分波次精确投放**（避免一次性撒网被当广告刷屏）：
    - **基建收录**：完善 GitHub Topics（`video-editing`, `whisper`, `davinci-resolve`, `bilibili`, `mcp-server`, `electron`, `local-first`），提交至相关 `Awesome-MCP`、`Awesome-Local-AI` 列表。
    - **中文首发**：V2EX（创造/分享）、少数派、B 站实操演示视频（直击「剪映 SVIP 涨价后本地替代 + 一鱼多吃做笔记与达芬奇粗剪」痛点）。
    - **英文首发**：Hacker News（Show HN）、Reddit（`r/LocalLLaMA`、`r/davinciresolve`、`r/VideoEditing`、`r/selfhosted`），标题紧扣 *Open-source local-first alternative to Descript/Eddie AI/OpusClip that exports to DaVinci Resolve & Obsidian*。

---

## 4. 与既有决策的冲突点（必须显式拍板）

1. **仓库门面重构**：当前 GitHub 远端（`origin`）及历史说明以 `bili-scribe` 共用同一仓库为前提；对外作为独立品牌 `VideoWorkbench` 主推时，需拍板**是否把公开主分支门面彻底切换为 VideoWorkbench，或保留历史文档在归档目录**。
2. **内部开发记录去留**：`docs/plan-*.md`、`docs/decisions-*.md` 与 `AGENTS.md` 中部分协作过程记录对外部用户过于冗长甚至含本机路径，需拍板是「脱敏保留在 `docs/`」还是「迁移至独立私有分支/仅留精简架构决策文档」。

---

## 5. 新对话必聊的 `grill` 决策问题清单

1. **仓库结构与公开粒度**：`cunnak/videoworkbench` 公开分支中，`bili_scribe/` 与历史 `docs/plan-*.md`、`AGENTS.md` 如何整理脱敏，才能既尊重历史又不吓跑想看源码的外部贡献者？
2. **种子内测人选与反馈渠道**：从哪里找那 5–10 个真实种子测试者？用 GitHub Discussions、单独内测群还是表单收集他们前 10 分钟的录屏/卡点？
3. **CI 构建与发版权限**：Windows 安装包如何在 GitHub Actions（`windows-latest` runner）全自动编出并做冒烟测试？是否申请免费开源代码签名（如 SignPath）？
4. **核心演示素材选型**：首屏 15 秒 GIF 和 60 秒视频分别用哪条具体的公开版权视频做样本（必须确保无版权争议，英文演示优选 CC 协议高质量技术播客/演讲，中文演示优选自有素材或授权素材）？
5. **首发当日值守预案**：`v1.0.0` 投放后前 72 小时集中涌入 Issue 时，哪些问题立即热修发 `v1.0.1`，哪些统一归入 `v1.1`？

---

## 6. 边界与验收标准

### Out of Scope（本阶段不做）
- 不在发版前夕临时加新大功能（功能冻结，只修内测暴露的稳定性/安装/引导缺陷）。
- 不做付费墙或 SaaS 收费入口（保持纯粹 MIT 开源建立第一波信任）。

### Definition of Done（验收标准，按 `docs/decisions-oss-roadmap-phase4.md` D5/D6 口径校准）
- [x] 全仓搜索个人本机绝对路径与敏感调试配置为 0 命中（`scripts/scan_privacy.py --strict` 输出 `PRIVACY_VIOLATIONS=0 PASS`，`desktop/tests/evidence/` 与 `docs/screenshots/` 清零，全量 `pytest` 后工作区零脏文件）。
- [x] 根 `README.md` 与 `README.zh-CN.md`、`CONTRIBUTING.md`、`docs/architecture.md` / `docs/development.md`、中英 Issue 模板、正式应用图标（`desktop/build/icon.ico`）与 `v1.0.0` 宿主机全仓门禁（`pytest` 3,202 passed / `accept_desktop_package` 131/131 / 便携 ZIP 独立探针）全部通过；详见 [Phase 4 收口报告](../reports/2026-12-07-phase4-closure-report.md)。
- [x] GitHub Actions 双工作流（`ci.yml` Run `47753749785`/`47763254536` + `build-windows.yml` 预演 Run `47771119832` 与 `v1.0.0` Tag 发版 Run `47781136368`）均在远端 `windows-latest` 实跑全绿，已自动发布 GitHub Release `v1.0.0`。
- [x] 从 GitHub Release `v1.0.0` 下载真实安装包与便携 ZIP 在一次性纯净 Win11 虚拟机完成全链路终验（`SHA256SUMS.txt` 全匹配、NSIS `/S` + 图标实测、双 `--package-probe` 26/26 PASS、零 Python `videoworkbench-mcp.cmd` 导出 FCPXML 闭环、Session 1 `en-US` 首启 GUI 截屏与零 TCP/零 `~/.bili-scribe` 隔离，测完已销毁临时 VM；详见 [Phase 4 收口报告](../reports/2026-12-07-phase4-closure-report.md) §5.1）。
- [ ] ~~完成至少 5 名非开发者/陌生创作者的种子内测，清零阻断首启和导出的 P0 问题；上线 15 秒 GIF 与实操视频并做社区推广~~（按 `decisions-oss-roadmap-phase4.md` D6 / Q7 显式顺延至 `v1.0.0` 个人自用稳定后另行启动）。

---

## 7. 新对话开场提示词（直接复制使用）

```text
我已完成 VideoWorkbench 的 Phase 1–3，现在准备启动开源增长路线图的 Phase 4（公开仓脱敏整理、双语门面 README 重写、种子内测与 v1.0.0 正式首发）。

请你先只读阅读以下资料建立上下文（先不要修改任何代码）：
1. docs/roadmap/00-overview.md
2. docs/roadmap/phase-04-open-source-launch-and-seed-beta.md
3. docs/research/2026-12-01-videoworkbench-competitors.md
4. README-VideoWorkbench.md 与仓库根目录现状

读完后严格按照 `grill` 技能（<SKILLS_DIR>/grill/SKILL.md）与我拍板公开仓脱敏范围、GitHub Actions 发版方案、演示素材版权与种子内测组织方式，再制定执行清单。
```
