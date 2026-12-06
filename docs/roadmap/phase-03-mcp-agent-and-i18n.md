# Phase 3：2026 生态分发杠杆（`videoworkbench-mcp` + `SKILL.md` + 全站双语 `zh-CN` / `en-US`）

- 所属阶段：Phase 3 / 5（建议随 `v1.0.0` 同步发布）
- 上游总览：[00-overview.md](00-overview.md)
- 前置依赖：Phase 1–2 完成（NLE 通道、Obsidian 导出、独立数据目录与 CLI/RPC 接口已冻结）

---

## 1. 阶段定位与背景

2026 年 GitHub 开源视频工具的流量和推荐主战场已经发生变化：`AutoClip`（`uvx autoclip-mcp`）、`OpenShorts`（内置 MCP Server + API）、`HotClip`（CLI + MCP）、`Eddie AI` 全部把 **MCP Server + Agent Skill** 做成了标配。许多开发者和创作者不再通过“翻软件网站”发现工具，而是在 Claude Code / Cursor / Codex / Antigravity 里直接接入 MCP。

VideoWorkbench 的 `video_workbench/cli.py` 已经做到了全链路只走 RPC、原生支持 `--json` 单行输出和规范退出码（`0/1/2/3/130`），在上面包一层薄 `stdio` MCP Server 的工程成本只需 2–3 天，却能直接打通 `Awesome-MCP` 与 AI Agent 分发池；同时，补全全站 `en-US` 英文界面是把 GitHub Star 天花板从中文圈（3k–8k）推向全球圈（15k+）的关键动作。

---

## 2. 前置条件与进入门槛

- Electron 新壳迁移时已做好 `i18n` key 预埋（或在此阶段统一扫描收口）。
- `video_workbench/cli.py` 与 `app/service.py` 对应 Phase 1 新增的 `fcpxml` / `premiere_xml` / Obsidian 导出 RPC 已稳定。

---

## 3. 本阶段核心交付范围（Concrete Deliverables）

### 3.1 薄封装 `videoworkbench-mcp` + 仓内 `SKILL.md`
- **涉及模块**：新增 `video_workbench/mcp_server.py`（或独立轻量包入口）、`pyproject.toml` / `uvx` 脚本配置、`.mcp.json`、仓内 `skills/videoworkbench/SKILL.md`。
- **目标动作**：
  - 采用 **`stdio` 传输**（零 TCP 端口监听，完全符合仓库 CSP 与安全红线），内部复用 `WorkbenchService` / `cli.py` 既有 RPC 链路，绝不另写一套业务逻辑。
  - 暴露核心只读与本地生产工具：`get_workbench_info`、`list_projects`、`ingest_video`、`transcribe_video`、`summarize_video`、`extract_clips`、`export_nle`、`export_markdown_note`。
  - **严格安全红线**：MCP 层**绝对不暴露直接发布 B 站评论/笔记/专栏的写操作**，最多只允许生成本地发布草稿预览，守住“人类三关确认才发布”的防封号底线。
  - 提供配套 `SKILL.md`，让外部 Agent 学会一条命令完成「长视频解析 → 生成 Obsidian 笔记 + 达芬奇时间轴」。

### 3.2 全站 `zh-CN` / `en-US` 双语界面与本地化
- **涉及模块**：`desktop/src/` i18n 字典（`zh-CN.json` / `en-US.json`）、`video_workbench/config.py`（扩展 `app.language` 支持 `zh-CN | en-US`）、`video_workbench/app/errors.py`（错误提示本地化或代码+可读文本映射）、设置页语言切换。
- **目标动作**：
  - 完成新壳全部 7 个工作区、系统托盘/Toast、命令面板与设置项的英文翻译；遵循专业视频软件术语（如 `Timeline`、`In/Out`、`Ripple`、`Proxy`、`Clean Feed`、`Scrubby Slider`），杜绝机翻腔。
  - 确保英文界面下的默认输出偏好合理（例如默认摘要/字幕目标语言可随系统或项目设置，而非硬编码输出中文）。
  - **严守字节锁红线**：绝不改动 6 份字节锁定提示词 `video_workbench/resources/prompts/*.txt`；如需英文提示词，仅可通过只读新增独立英文模板文件或按语言分支路由实现，不可触碰原中文 locked 文件。

---

## 4. 与既有决策的冲突点（必须显式拍板）

1. **扩展 `app.language`**：`README-VideoWorkbench.md` 表格原写 `app.language` 仅 `zh-CN`；需正式升级为 `zh-CN | en-US`（默认可跟随 OS 语言自动选定并支持手动切换）。
2. **字节锁提示词与英文用户输出语言**：既要不碰 `resources/prompts/*.txt`（保持中文质量与测试锁死），又要让英文区用户对英文 YouTube 视频输出自然英文总结——必须显式拍板英文提示词的存放目录与路由机制。
3. **打包集成方式**：`videoworkbench-mcp` 是作为桌面安装包自带的可执行命令/开关（如 `VideoWorkbench.exe --mcp`），还是独立发布到 PyPI 供 `uvx videoworkbench-mcp` 调用（或两者兼顾）？

---

## 5. 新对话必聊的 `grill` 决策问题清单

1. **MCP 分发形态**：对外推 `uvx videoworkbench-mcp`（适合轻装命令行与 Docker/Agent 玩家）还是由桌面安装包直接注册本机 MCP 路径（开箱即用免装 Python），还是双轨并行？
2. **MCP 长耗时任务交互模式**：转录/切片动辄 3–10 分钟，MCP 工具调用是走「阻塞等待直到返回进度/超时」还是「立即返回 `job_id` + 提供 `get_job_status` 轮询工具」？
3. **英文用户总结与字幕 Prompt 路线**：在不碰 6 份字节锁定 `.txt` 的前提下，是新建 `resources/prompts/en/` 独立目录做英文原生模板，还是在运行时通过系统指令后缀控制输出语种？
4. **B 站专属页面在英文模式下的呈现**：切换 `en-US` 后，「B 站笔记发布」阶段是保留并说明为 *Bilibili Notes Publishing*，还是允许用户按地区偏好隐藏特定平台面板？
5. **文档与示例同步**：MCP 上线时是否同步把 `.mcp.json` 与 Claude Code / Cursor / Antigravity 接入样例写清？

---

## 6. 边界与验收标准

### Out of Scope（本阶段不做）
- 不做 20 国小语种机器翻译（只把中文与英文两套做到母语级准确，避免半吊子多语破坏专业感）。
- 不开 HTTP/SSE 远程网络版 MCP 服务（坚持本地 `stdio` 零端口原则）。

### Definition of Done（验收标准）
- [x] 使用真实 MCP 客户端（如 Claude Code / Cursor / MCP Inspector）通过 `stdio` 启动 `videoworkbench-mcp`，成功跑通「读取信息 → 传入视频 → 转录 → 总结 → 导出达芬奇 OTIO 与 Markdown 笔记」，确认零 TCP 端口监听。（见 `docs/reports/2026-12-07-phase3-closure-report.md`：冻结态 `VideoWorkbenchSidecar.exe --mcp` 与 `resources/videoworkbench-mcp.cmd` 双腿 `stdio` 闭环 + 便携 ZIP 独立探针全绿，源码单测覆盖完整 `transcribe_video`/`summarize_video` 异步链。）
- [x] 验证 MCP 工具列表中**不存在**任何绕过人工确认直发 B 站社区的接口。（固定 12 工具，0 `publish.*` 机械锁。）
- [x] 将桌面端切换为 `en-US`，遍历全部 7 个工作区、设置页、命令面板与常见错误弹窗，零未翻译中文残余、零文本溢出截断或布局错位。（按 Post-M6 D17.1 及 `decisions-oss-roadmap-phase3.md` 校准为 6 工作区含 *Publish to Bilibili* 子视图；`1440×900` 与 `1100×760` 双视口实测均 `39/39 PASS`。）
- [x] 校验 `git diff` 确认 6 份 `video_workbench/resources/prompts/*.txt` 字节哈希零变动。

---

## 7. 新对话开场提示词（直接复制使用）

```text
我已完成 VideoWorkbench 的 Phase 1 和 Phase 2，现在准备启动开源增长路线图的 Phase 3（MCP Server + Agent Skill + 全站 zh-CN/en-US 双语国际化）。

请你先只读阅读以下资料建立上下文（先不要修改任何代码）：
1. docs/roadmap/00-overview.md
2. docs/roadmap/phase-03-mcp-agent-and-i18n.md
3. AGENTS.md（特别核对零 TCP 端口、MIT 协议与 prompts/*.txt 字节锁条款）
4. video_workbench/cli.py 与 video_workbench/app/service.py

读完后严格按照 `grill` 技能（C:\Users\b1596\.gemini\config\plugins\dsh-utility-skills\skills\grill\SKILL.md）与我逐项拍板 MCP 形态（uvx vs Sidecar 开关）、长任务轮询机制、英文 Prompt 隔离策略与双语 UI 细节，再制定实施计划。
```
