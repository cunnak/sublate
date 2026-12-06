# 决策档案：开源竞争与增长路线图 · 阶段 3（Phase 3 MCP Server + Agent Skill + 全站双语国际化）

> 制定日期：2026-12-06  
> 协作模式：`grill` 两轮对齐（Q1–Q7 全部拍板，4 档深挖）+ 代码现状一手实查校准  
> 前置依赖：Phase 0（`9601554`）、Phase 1（`4c811db`）与 Phase 2（`27ca784`，零 GPL 专用 Sidecar + 内置 LGPL FFmpeg + 首启向导 + NSIS/便携 ZIP + 纯净 Win11 虚拟机闭环，`rpc_baseline = 150`）均已合入 `main`  
> 关联文档：[roadmap/00-overview.md](roadmap/00-overview.md) · [roadmap/phase-03-mcp-agent-and-i18n.md](roadmap/phase-03-mcp-agent-and-i18n.md) · [decisions-oss-roadmap-phase0.md](decisions-oss-roadmap-phase0.md) · [decisions-oss-roadmap-phase1.md](decisions-oss-roadmap-phase1.md) · [decisions-oss-roadmap-phase2.md](decisions-oss-roadmap-phase2.md) · [reports/2026-12-06-phase2-closure-report.md](reports/2026-12-06-phase2-closure-report.md)

---

## D0｜定位校准、前置基线与全仓红线

1. **路线图旧稿实查校准**：
   - [phase-03-mcp-agent-and-i18n.md](roadmap/phase-03-mcp-agent-and-i18n.md)（12-01 旧稿）写作「全部 7 个工作区」「B 站笔记发布阶段」，经实查 Post-M6 D17.1 已将顶栏工作区收口为 **6 阶段**（`capture` / `library` / `subtitle` / `summary` / `clip` / `merge`），原独立 `publish` 已并入「总结」台子视图（`#/publish` 路由归一至 `summary` + `summaryView: "publish"`）。
   - 旧稿中设想的 `uvx videoworkbench-mcp` 受制于仓内无 `pyproject.toml` 且 `video_workbench` 仍有 7 个核心模块直接 `import bili_scribe`（不在 PyPI），Phase 3 校准为**复用 Phase 2 已建成的零 GPL 专用 Sidecar（`VideoWorkbenchSidecar.exe --mcp`）为主分发形态**，实现零 Python、零全局 FFmpeg 开箱即用。
   - Phase 3 收口为 4 大交付面：**D1 零依赖 `stdio` MCP Server 与 Agent Skill**、**D2 全站 `zh-CN`/`en-US` 双语界面与主进程/后端语义码全链路收口**、**D3 英文 AI 总结/字幕/Obsidian 导出联动（零触碰字节锁）**、**D4 打包集成、自动化 MCP/双语 E2E 与 Phase 3 收口门禁**。
2. **RPC 基线与配置增量**：
   - 当前 RPC 基线为 **`150`**（`tests/wb/rpc_baseline.txt` + `tests/wb/test_sidecar_pipe.py` 双向锁定）。
   - Phase 3 原则上**复用既有 150 条 RPC**（MCP Server 内部只走 `WorkbenchService.router.dispatch`，绝不另起一套业务逻辑；桌面设置页「MCP 接入」读取打包态 `VideoWorkbenchSidecar.exe` 绝对路径走 Electron 主进程 shell bridge，不增加无必要 RPC）。若实施中确需新增纯只读辅助 RPC，须同步更新双向基线。
   - 单文件 `workbench.json` 配置增量：
     - `llm.summary_language: str = "follow_ui"`（合法值 `"follow_ui" | "source" | "zh-CN" | "en-US"`）；
     - `app.language` 正式升级为 `"zh-CN" | "en-US"` 单一权威真源，`desktop.language` 与其自动双向镜像，消除双字段漂移；
     - 纯净首次启动（无 `workbench.json`）按 OS 系统语言自动初选 `app.language`（`zh*` → `"zh-CN"`，其余 → `"en-US"`），老用户已有配置绝不覆盖。
3. **既有口径显式升级（Supersedes）**：
   - 修订 `README-VideoWorkbench.md` 中 `app.language` 仅支持 `zh-CN` 的旧口径，正式升级为支持 `zh-CN | en-US`（首启按 OS 自动初选并支持全站即时热切换）。
   - 严守全仓红线：
     - 保持 **MIT License** 与打包产物零 GPL/AGPL 二进制；
     - 保持 **零 TCP 端口监听** 与严格 CSP `connect-src 'none'`（MCP Server 严格走本地 `stdio`，绝不开 HTTP/SSE 端口）；
     - 严禁修改 `bili_scribe/**`、6 份字节锁定提示词 `video_workbench/resources/prompts/*.txt` 以及 vendored 锁定文件 `video_workbench/core/summary/{roles,summarizer}.py`、`video_workbench/infra/notecache.py`；
     - 严禁在 MCP 工具列表暴露任何 B 站社区发布写操作（守住「人类三关确认」防封红线）。
   - Out of Scope：不做 20 国小语种机翻；不开远程 HTTP/SSE MCP 服务；不在本阶段发 PyPI `uvx` 包（留待 Phase 4/5 视外部需求评估）；不重跑完整 VirtualBox 虚拟机实测（留给 Phase 4 `v1.0.0` 发版关口）。

---

## D1｜零依赖 `stdio` MCP Server、分发生态与进程安全边界（Q1 = 1A+2A, Q2 = A, Q5 = 1A+2A）

### 1.1 分发形态与零依赖协议实现（Q1 = 1A+2A）

- **结论与理由**：
  1. **Sidecar 原生 `--mcp` 入口**：
     - 新增 `video_workbench/mcp_server.py`（可独立 `python -m video_workbench.mcp_server [--config PATH]` 启动），并在 [sidecar_entry.py](../video_workbench/sidecar_entry.py) 注册 `--mcp` 管道子入口（顺序早于 `argparse` 与 `_ensure_streams()`，复用 `_bind_stdio()` 独占真实 fd 1/2 管道，绝不把日志污染到 stdout）。
     - 桌面发行包（NSIS + 便携 ZIP）随包附带轻量垫片脚本 `videoworkbench-mcp.cmd`（转发至 `resources\sidecar\VideoWorkbenchSidecar.exe --mcp %*`），实现免 Python、免 `uv`、免系统 FFmpeg 的零依赖 MCP 接入。
  2. **零依赖纯 Python stdlib MCP stdio 协议（JSON-RPC 2.0）**：
     - 不引入 `mcp` / `fastmcp` SDK，直接用 Python 标准库实现 MCP `stdio` 协议帧（`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`、可选 `notifications/progress`），规避新增 `anyio`/`httpx`/`starlette` 依赖，保证 **MIT 零风险、Sidecar 体积增量为 0 MB**。
  3. **桌面端一键接入与仓内生态资产**：
     - 在 Electron 设置页新增「MCP 接入」区块：自动读取当前运行/安装态的 `VideoWorkbenchSidecar.exe --mcp`（或 `videoworkbench-mcp.cmd`）精确路径，提供 Claude Code / Cursor / Antigravity 标准 JSON 配置一键复制与健康自检；
     - 仓内提供 `.mcp.json`（开发态接入模板）与 `skills/videoworkbench/SKILL.md`（指导外部 Agent 用一条闭环完成「入库 → 转录 → 总结 → 导出 Obsidian 笔记 + 达芬奇/FCPXML 时间轴」，明确异步轮询节奏与常见错误处理）。

### 1.2 12 个核心工具清单与 B 站发布绝对红线（Q5 = 1A）

- **结论与理由**：MCP 层全部通过 `WorkbenchService.router.dispatch` 复用既有业务与校验规则，固定暴露以下 **12 个工具**（覆盖只读查询、入库、生产、导出与任务控制全闭环）：

| 类别 | MCP 工具名 | 底层复用 RPC | 说明 |
| --- | --- | --- | --- |
| 环境与项目 | `get_workbench_info` | `app.info` + `app.onboard` + `nle.info` | 返回版本、数据路径、内置 FFmpeg/ASR/LLM 就绪态与 NLE 通道 |
| 环境与项目 | `list_projects` | `library.list` | 分页/筛选列出本地项目及状态 |
| 环境与项目 | `get_project` | `library.get` + `summary.get` + `subtitle.get` 摘要 | 查看单项目元信息、字幕/总结/片段就绪情况 |
| 生产（异步） | `ingest_video` | `import.local` / `download.resolve` + `download.start` | 统一接收本地视频路径或 B 站 / YouTube URL |
| 生产（异步） | `transcribe_video` | `transcribe.start` | 触发本地 ASR 转录（支持指定模型/语种） |
| 生产（异步） | `summarize_video` | `summary.start` | 触发结构化总结（支持 `role`、`summary_language`、`extra_prompt`） |
| 生产（异步） | `extract_clips` | `clip.analyze` / `clip.create` | AI 选段分析或按起止毫秒创建粗剪片段 |
| 导出 | `export_subtitle` | `subtitle.export` | 导出 `.srt` / `.ass` / 双语字幕文件 |
| 导出 | `export_nle` | `clip.deliver` | 导出 NLE 时间轴（支持 `fcpxml`/`otio`/`premiere_xml`/`bundle`/`jianying` 与伴生 `.srt`） |
| 导出 | `export_markdown_note` | `summary.export` | 导出 1280px 截图 Obsidian 图文笔记包 |
| 任务控制 | `get_job_status` | `job.get` | 查询后台任务进度、阶段、结果路径与错误归因 |
| 任务控制 | `cancel_job` | `job.cancel` | 取消指定在途后台任务 |

- **发布安全红线（1A）**：MCP 工具列表**彻底不暴露任何 `publish.*` 工具**（连草稿预览也不放，B 站发布与三关人类确认完全归桌面端独占），并由机械单元测试断言 `tools/list` 零 `publish` 相关工具。

### 1.3 长任务交互模型与底层隐患强制修复（Q2 = A, Q5 = 2A）

- **长任务交互（Q2 = A）**：
  - 4 个长耗时生产工具（`ingest_video`、`transcribe_video`、`summarize_video`、`extract_clips`）统一采用**异步默认**：默认 `wait_seconds = 0` 立即返回 `job_id` 与初始状态；
  - 支持可选参数 `wait_seconds`（范围 `0..120`，上限钳制在 120s 防撞 MCP 客户端超时）：在窗口内轮询并按 MCP `progressToken` 推送进度通知；若到期仍未完成，**不中断后台任务**，返回 `{ status: "running", job_id, progress, stage, timed_out: true }` 交由 Agent 继续调用 `get_job_status`。
- **底层必修隐患 1：冻结态 MCP 自动发现内置 LGPL FFmpeg**：
  - 实查 [ffmpeg.py](../video_workbench/infra/ffmpeg.py) 当前仅读环境变量 `WB_BUNDLED_FFMPEG_DIR`（此前由 Electron 主进程注入）。MCP 客户端直接启动 `resources/sidecar/VideoWorkbenchSidecar.exe --mcp` 时不会设该变量，将在无全局 FFmpeg 机器上误报缺失。
  - 修复：`sidecar_entry.py`（及 `infra/ffmpeg.py:resolve_binary`）在冻结态且 `WB_BUNDLED_FFMPEG_DIR` 未设置时，自动回退探测同级 `Path(sys.executable).resolve().parents[1] / "ffmpeg" / "bin"`（存在 `ffmpeg.exe` + `ffprobe.exe` 即识别为 `"bundled"`）。
- **底层必修隐患 2：SQLite 双进程并发与优雅退出零孤儿（Q5 = 2A）**：
  - 在 [db.py](../video_workbench/infra/db.py) 显式补齐 `PRAGMA busy_timeout = 5000`（配合既有 `journal_mode=WAL`），确保 MCP 进程与已打开的 Electron 桌面端同时读写 `wb.db` 不易触发 `database is locked`；
  - MCP 客户端断开（stdin EOF / SIGTERM）时，MCP 服务立即触发优雅关停：取消本进程内在途后台任务、回收其拉起的 `ffmpeg`/`asr_worker`/`yt-dlp` 子进程并在 `wb.db` 留清中断/取消态（后续可重试），严格守住零孤儿进程红线。

---

## D2｜全站 `zh-CN` / `en-US` 双语界面与全链路本地化（Q4 = 1A+2A, Q6 = 1A+2A+3A）

### 2.1 语言真源收口、首启 OS 探测与即时热切换（Q6 = 1A+2A）

- **实查事实**：[config.py](../video_workbench/config.py) 中 `app.language` 与 `desktop.language` 两字段并存且尚未同步；[desktop/src/i18n/index.ts](../desktop/src/i18n/index.ts) 中 `en-US` 仍回落 `zhCN`，`useT()` 无 React 订阅机制。
- **结论与理由**：
  1. **单一权威真源**：以 `app.language`（`"zh-CN" | "en-US"`）为配置唯一真源；`app.settings.put` 与 `app.desktop_prefs.put` 修改任一语言字段时后端自动双向镜像保持 `app.language == desktop.language`，消除双端漂移。
  2. **纯净首次启动 OS 语言自动初选（Q6 = 1A）**：
     - 当配置首次新建（`workbench.json` 不存在且未发生旧配置迁移）时，按 OS 系统语言自动初选默认语言（Electron 主进程 `app.getLocale()` / Python `locale` 以 `zh` 开头 → `"zh-CN"`，其余 → `"en-US"`）；
     - 首启向导顶部（及顶栏/设置页「通用」）提供一键中/英切换，随时可改；老用户已存在的 `workbench.json` 绝不覆盖。
  3. **全站即时热切换（Q6 = 2A）**：
     - 升级 `desktop/src/i18n/index.ts`：引入外部订阅存储（`useSyncExternalStore`），`setLocale(locale)` 触发全部使用 `useT()` / `useLocale()` 的 React 组件即时重绘、同步更新 `document.documentElement.lang`、并通过 Electron IPC 通知主进程实时刷新系统托盘菜单与原生菜单文案，**全程无需重启应用**。

### 2.2 全链路真英文翻译覆盖面（Q4 = 1A+2A, Q6 = 3A）

- **结论与理由**：
  1. **前端字典（`desktop/src/i18n/en-US.ts`）**：
     - 严格声明为 `Record<I18nKey, string>`，由 `tsc --noEmit` 在编译期拦截任何漏翻或拼写错误，覆盖现有全部 **1,201+** key 及 Phase 3 新增 key；
     - 全站采用专业后期/剪辑软件术语（`Timeline`、`In / Out`、`Ripple`、`Proxy`、`Clean Feed`、`Scrubby Slider`、`Rough Cut`、`Keyframes`、`Subtitles`、`Burn-in`），严禁机翻腔；
     - **B 站专属功能（Q4 = 1A）**：总结台内的「发布到 B 站」子视图与设置页 B 站登录/采集项保留并完整英文化（如 *Publish to Bilibili*、*Bilibili Account*），明确标示适用平台，不隐藏功能。
  2. **清理残留裸中文（Q6 = 3A）**：
     - 将 `desktop/src/` 生产代码剩余 **5 处**裸中文（`NleDeliveryPanel.tsx` 4 处 + `ProjectCapsule.tsx` 1 处）迁入 i18n 字典，并更新 `bare_cjk_baseline.txt`（仅保留内部验收页 `Showcase.tsx` 与 `M2AcceptancePanel.tsx` 豁免）；
     - 为 `desktop/electron/` 主进程补齐轻量双语字典，将实查存在的 **18 处**主进程裸中文（系统托盘、文件/目录选择对话框标题、弹出窗标题、异常提示等）全部收口并纳入裸中文静态扫描范围。
  3. **后端可见文案全链路语义码映射（Q4 = 2A）**：
     - 后端继续保留既有中文 `message` / `label` / `note` / `stage` 字段（确保 CLI 与既有 3,115 条 `tests/wb` 零破坏），同时以 **additive 语义码** 覆盖所有会渲染到 UI 的后端数据：
       - `summary.roles`：角色名、一句话标语、备注、退役后缀在前端按 `role.key` 走 i18n 映射（后端已有 `key` 真源，不破坏既有中文 `name`）；
       - `app.onboard`：每个步骤的 `title` / `detail` / 状态说明补齐 `title_code` / `detail_code` / `params`；
       - `job.stage` / 任务类型：补齐规范 `stage_code`（覆盖下载、转码、ASR、分段预读、生成/批判/修订、切片、合并、导出全阶段），前端按 code 渲染双语进度；
       - 高频 `WBError`：对用户可见的主要业务错误（配置校验、模型未配置、LLM 鉴权/超时/404、依赖缺失、文件不存在、磁盘满、YouTube/B 站解析与字幕错误、导出冲突等）补齐 `msg_code` + `msg_params`，前端 `resolveRpcError` 自动按 `msg_code → err.<code>` 渲染精准英文，杜绝 `en-US` 界面蹦出后端中文原文。

---

## D3｜英文 AI 总结、字幕与 Obsidian 导出联动（Q3 = A, Q7 = 1A）

- **实查事实**：6 份 `video_workbench/resources/prompts/*.txt` 以及 vendored 副本 `core/summary/{roles,summarizer}.py` 全部受字节锁保护，不可修改；而 `core/summary/summarizer.py` 会将中文 `OUTPUT_CONTRACT`、`USER_TEMPLATE`、`CRITIQUE_PROMPT`、`REVISE_PROMPT` 拼入 LLM 请求；[note_export.py](../video_workbench/core/note_export.py) 与 [summarizer.py](../video_workbench/core/summarizer.py) 的 Obsidian/Markdown 章节标题亦硬编码中文。
- **结论与理由**：
  1. **新增输出语种配置（Q7 = 1A）**：
     - `LlmConfig` additive 新增 `summary_language: str = "follow_ui"`，合法值：
       - `"follow_ui"`（**默认**）：跟随界面语言 `app.language`（中文界面看英文 YouTube 仍默认出中文笔记；英文界面看全球视频默认出英文笔记）；
       - `"source"`：跟随视频转录字幕检测语种（英文素材出英文、中文素材出中文）；
       - `"zh-CN"` / `"en-US"`：显式强制锁定输出语种（同时支持在 `summary.start` RPC 与 MCP `summarize_video` 单次调用传参覆盖）。
  2. **零触碰字节锁的英文输出协议注入（Q3 = A）**：
     - 当本次总结解析出的目标输出语种为 `"en-US"` 时，**不修改任何字节锁文件**，仅在合法适配器层 [core/summarizer.py](../video_workbench/core/summarizer.py) 的 `SummaryLLM.chat()` 边界（紧接在 `OUTPUT_CONTRACT` 之后的 system 指令或 user 指令末位，覆盖生成/批判/修订及分段预读各轮）注入简洁、强约束的英文输出指令：保持 JSON 字段键名（`one_line`/`summary_md`/`key_points`/`timeline`/`caution`/`comment_short`/`revise_note`）与角色方法论深度不变，所有自然语言值均使用地道英文撰写；
     - 当目标输出语种为 `"zh-CN"` 时，请求载荷与既有严格对账模式**逐字节完全一致**，零回归风险。
  3. **Obsidian Markdown 导出与采集默认偏好联动（Q7 = 1A）**：
     - [note_export.py](../video_workbench/core/note_export.py) 与 [summarizer.py](../video_workbench/core/summarizer.py) 的 Markdown 渲染/导出章节标题（如 `## Timeline` / `Key Points` / `One-line Summary` / `Caveats` / `Transcript`）按本次总结输出语种双语化；中文输出与既有格式逐字一致，守住全部现有导出测试；
     - 纯净首启初选为 `en-US` 时，初始化默认 `collect.prefer_subtitle_lang` 为英文优先（`["en", "en-US", "en-GB", "zh-CN", "zh-Hans"]`），并确保 `subtitle.translate.target = "auto"` 在 `en-US` 界面下按合理默认方向工作（老用户已有配置不动）。

---

## D4｜实施分片建议与打包同步

待本决策档确认后，按 4 个独立可验证切片推进（沿用 DSH 协作 + AGY 独立审查打回节奏，工作分支 `feat/oss-phase3`）：

- **S1（MCP Server 核心 + 底层并发/FFmpeg 加固 + Skill 文档）**：落地零依赖 `stdio` `mcp_server.py`、`sidecar_entry.py --mcp`、12 工具、冻结态内置 FFmpeg 自动回退探测、`db.py` `busy_timeout=5000`、stdin EOF 优雅回收、`videoworkbench-mcp.cmd`、`.mcp.json`、`skills/videoworkbench/SKILL.md` 及全套 MCP 协议与安全红线单测。
- **S2（语言真源收口 + 英文 AI 总结/Obsidian 导出 + 后端语义码全链路）**：落地 `app.language` ↔ `desktop.language` 同步、首启 OS 语言探测、`llm.summary_language` 与 `SummaryLLM.chat()` 英文协议注入、Obsidian 双语模板，以及 `summary.roles` / `app.onboard` / `job.stage` / 高频 `WBError` 的 additive 语义码补齐。
- **S3（全站 `en-US` 翻译 + React 热切换 + Electron 主进程 i18n + 设置页 MCP 接入）**：完成 `en-US.ts`（1,201+ key 零漏翻）、`useT()` 响应式热切换、清零 `desktop/src` 5 处与 `desktop/electron` 18 处生产裸中文、设置页「MCP 接入」一键复制面板与首启向导顶部语言切换。
- **S4（打包集成、真 stdio MCP 闭环、双语 E2E 视觉核查与 Phase 3 收口）**：重打专用 Sidecar 与 NSIS/便携 ZIP（含 `videoworkbench-mcp.cmd`），跑通真实打包态 `VideoWorkbenchSidecar.exe --mcp` 全流程与 `en-US` 全 6 阶段 Electron E2E + 截图验收，出具脱敏收口报告并勾选路线图 DoD。

---

## D5｜阶段 3 验收门禁（Definition of Done · Q7 = 2A）

进入 Phase 4 前必须全部实测绿灯：

1. **真实打包态 MCP `stdio` 全链路闭环**：
   - 使用独立 MCP `stdio` 客户端直连打包态 `VideoWorkbenchSidecar.exe --mcp`（与 `videoworkbench-mcp.cmd`），实测跑通 `initialize → tools/list → get_workbench_info → ingest_video(演示素材) → transcribe_video → summarize_video(mock 英文输出校验) → export_nle(fcpxml) + export_markdown_note(Obsidian)`；
   - 断言进程树**零 TCP 端口监听**、stdin 关闭后**零孤儿进程残留**、且不依赖环境变量 `WB_BUNDLED_FFMPEG_DIR` 即可自动命中包内 LGPL FFmpeg。
2. **MCP 发布安全红线机械门禁**：
   - 自动化测试校验 `tools/list` 恰含既定 12 个工具，且**不存在任何 `publish.*` 写操作或发布接口**。
3. **全站 `en-US` 双语与视觉零溢出实测**：
   - 新增 Phase 3 Electron E2E：验证纯净首启 OS 英文自动探测、运行时热切换 `zh-CN ↔ en-US`（含主进程托盘/对话框映射），切至 `en-US` 遍历全部 **6 个工作区**、设置页（含 MCP 接入区块）、首启向导、命令面板与高频错误弹窗；
   - 机检 DOM **零意外中文残余**，且实拍截图核查零文本截断溢出或布局错位；
   - `desktop/src` 生产代码与 `desktop/electron` 裸中文扫描全清零（仅内部 `Showcase.tsx` / `M2AcceptancePanel.tsx` 豁免）。
4. **英文总结/导出与字节锁零漂移**：
   - 自动化测试验证 `summary_language = follow_ui / source / zh-CN / en-US` 四态路由及 Obsidian 英文章节标题导出；中文模式下对账请求载荷零变化；
   - `git diff` + sha256 校验确认 `bili_scribe/**`、6 份 `video_workbench/resources/prompts/*.txt` 及 vendored 锁定文件字节哈希**零变动**。
5. **全仓工程回归与打包合规门禁**：
   - `.venv/Scripts/python.exe -m pytest tests/wb -q` 全绿（含 `rpc_baseline.txt` 双向校验、`test_summary_drift.py`、`test_sidecar_entry.py`、`test_gpl_scanner.py`）；
   - `ruff check .` / `ruff format --check --diff .` 不高于既有基线；
   - `desktop/` 下 `npm run typecheck`（`en-US.ts: Record<I18nKey, string>` 编译期零漏翻）、`check_colors.py`、`scan_preburial.py`（`PREBURIAL_VIOLATIONS=0 PASS`）、`npm run smoke` 全绿；
   - 升级后的 `scripts/accept_desktop_package.py`（含打包态 `--mcp` 与 `videoworkbench-mcp.cmd` 校验）及 `scripts/gpl_scan.py`（0 命中）全绿。
