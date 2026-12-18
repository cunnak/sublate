# Sublate 缺陷收敛与切片章节 HUD 增量 · 决策记录

> 状态：**已确认封板（Q1 – Q8）；Phase 3 右侧精炼注释卡待用户看演示图后另行拍板**
> 拷打强度：4 档（深挖：主动排查风险、遗漏与边界情况，两轮对齐）
> 日期：2026-12-18
> 基线提交：`repo` 主仓库 `main` 分支 `b37d54e`
> 适用范围：`repo/desktop/`（前端 UI/UX、刷新动效、设置页布局与切片台重构）、`repo/video_workbench/`（ASS 中文自动折行、任务标题/错误中文化、章节空降简介、Pillow+FFmpeg 章节 HUD 烧录、勾选合片导出、响度均衡）

---

## 一、已确认决策总表（Q1 – Q8）

### Phase 1：6 项实测缺陷全量修复

| 编号 | 缺陷 / 议题 | 确认结论 | 理由与实施要点 |
|---|---|---|---|
| **Q1（#1）** | 切片台信息架构、命名混淆与引导缺失 | **选 B（改名 + 归位重组 + 轻量引导）** | ① 顶栏「导出切片」改名「**导出当前**」，附当前生效规格摘要提示（如 `16:9 · 精确 · 无字幕`），消除与右侧 Tab 重名及黑盒感；<br>② 右侧 Inspector 3 Tab 按职责重组为：**`剪辑`**（起止/帧微调/去水子段 + 新增可编辑「简介 / 副标题」）、**`导出与交付`**（导出规格 + 竖屏构图追踪与 BGM 折叠收进导出参数 + 单条/批量/合片导出 + 导出历史 + NLE 交付）、**`封面与文案`**（专注发布物料，后续「章节空降简介」也落此 Tab）；<br>③ 顶栏增加 `?` 三步工作流提示，空候选态提供直白三步引导卡片（遵循 `DESIGN.md` 减法原则，不铺满屏常驻教学灰字）；<br>④ 同步更新依赖旧 Tab 结构/`data-testid` 的 E2E 测试，不留僵尸隐藏 DOM。 |
| **Q2（#2）** | 长句字幕不自动换行、左右冲出视频画面 | **选 A（全局默认自动折行，无新增开关）** | 在唯一 ASS 产出 owner [subtitles.py](../video_workbench/core/subtitles.py)（`format_ass`）中，基于 `PlayResX - margin_l - margin_r`、字号、`scale_x`、`spacing` 计算单行可用宽，统一对中文/中英混排超宽文本自动插 `\N`（中文优先标点后折行、防行首孤立标点、英文按词折行、保留用户手写换行）；完整显示不截断；双语布局根据下方实际折行数动态抬高上方字幕 `margin_v` 防止上下互压。精确预览、ASS 导出、硬字幕烧录一次同源治本，并对齐前端 `StylePreviewCanvas` 折行宽度口径，横屏（1280×720）与竖屏（720×1280）双画幅真渲验收。 |
| **Q3（#3）** | 「最近下载」裸露 `job_xxx` 及全站中文残留 | **选 B（定点修 + 全站 `zh-CN` 裸英文快扫）** | ① 后端 [repo.py](../video_workbench/infra/repo.py) `_job_target_title` 对 `download.batch` 补齐从 `payload["items"]` / `result["items"]` 取首集标题（单集显标题，多集无合集名显「`<首集标题>` 等 N 集」）；[RecentDownloadsSection.tsx](../desktop/src/pages/capture/RecentDownloadsSection.tsx) 兜底改为中文「下载批次」，`job.id` 移入 tooltip；<br>② [llm.py](../video_workbench/infra/llm.py) `_probe_reason` 拆解 `URLError.reason` 中的 `TimeoutError` / `ConnectionRefusedError` 等底层异常为中文归因，消灭 `连不上：timed out`；<br>③ [LlmProviderToolkit.tsx](../desktop/src/components/LlmProviderToolkit.tsx) 将 `thinking_protocol` 枚举值（如 `enable_thinking`）映射为中文可读标签；<br>④ [JobsPanel.tsx](../desktop/src/panels/JobsPanel.tsx) 已完成任务左侧图标由静止 `RefreshCw` 改为语义清晰的完成对勾（如 `CheckCircle2`）；<br>⑤ 快速通扫 `desktop/src` 与后端返回给前端的状态/错误文案，清理 `zh-CN` 模式下其他裸露英文枚举或内部 ID。 |
| **Q4-4（#4）** | 刷新图标点击后缺少动画反馈 | **全站共享最小一圈旋转反馈** | 抽共享 `useRefreshSpin` / `RefreshButton`（复用 `business-pages.css` 既有 `.wb-page__spin` 动画），点击后图标至少转满一圈（约 500ms），请求未完成则持续旋转至结束；严格尊重 `prefers-reduced-motion` 与 `data-motion="reduced"`。统一接入任务中心、最近下载、切片台、素材库、字幕台、合并台、发布台、设置页等全部刷新按钮。 |
| **Q4-5（#5）** | 窄宽缩放时「视频预览」代理提示栏被硬截断 | **选 5A（精简短语 + tooltip + 省略号兜底）** | 缩短 [VideoPlayer.tsx](../desktop/src/components/VideoPlayer.tsx) 代理提示胶囊默认文案（如「长片建议生成代理」，完整说明放入 `title` tooltip）；在 [timeline.css](../desktop/src/styles/timeline.css) 中给 `.wb-player__badge` 补齐 `max-width: 100%; overflow: hidden; text-overflow: ellipsis;` 兜底，不增高播放器头部、不丢右边框、不撞右侧按钮。 |
| **Q4-6（#6）** | 设置页「本机模型 / 服务商」卡片列宽错位 | **后代选择器通修 + 全设置 Tab 对齐巡检** | 将 [business-pages.css](../desktop/src/styles/business-pages.css) 中的 `.settings__stack > .styles__cards` 改为 `.settings__stack .styles__cards`，解除 `<LlmProviderToolkit>` 孙节点被 720px 截窄的 100px 断层；同步核查设置页全部 10 个 Tab 确保所有同级卡片统一对齐 `820px` 满宽。 |

---

### Phase 2：B站参考样式功能增量（源自 `BV1TnCXzQE5G`）

| 编号 | 议题 | 确认结论 | 理由与实施要点 |
|---|---|---|---|
| **Q5** | 本期功能范围 | **做 ① 章节空降简介 + ② 章节标题卡 HUD + ③ 音频响度均衡；④ 右侧精炼注释卡暂缓（待用户看实帧演示图后决定是否立项 Phase 3）** | 前 3 项直接复用现有三级章节树与 FFmpeg 管线，高价值低风险；渲染引擎抽象为通用图文 overlay 底座，为将来若做 Phase 3 注释卡预留零重构扩展口。 |
| **Q6** | 章节 HUD 适用导出形态 | **选 B（单条大章自动附子小节卡 + 新增「勾选合并导出为一条成片 / 整片带章导出」）** | ① 导出单条大章时：开头弹大章卡 + 若大章下有子小节，在各小节起点按重映射后的新时间码弹小节卡；导无子节点单条时仅在 `00:00` 弹一次；<br>② 新增「**合并为一条带章节导出**」（对勾选的多条章节按「原片时间」或「勾选顺序」拼接，支持各段已去水 `ranges`，全选大章即构成「完整长录播全片带章节 HUD 导出」）；<br>③ 章节空降简介（B站 `MM:SS 标题｜一句话简介` 格式）同步支持全片章节树、单大章子小节与合并导出重映射后的新时间轴，并可选写入 MP4 章节元数据。 |
| **Q7** | 章节 HUD 形态、参数与文案可编辑性 | **选 7C（两种显示模式可选，默认仅章首弹出）+ 克制参数面板 + 补齐可编辑「简介 / 副标题」** | ① 触发模式可选：**仅章首弹出 N 秒（默认 5s，淡入淡出）** / **章首大卡 5s + 其余时间收缩为角落迷你角标**（默认前者）；<br>② 参数面板严守 `DESIGN.md` 克制原则，仅露核心项：开关、触发模式、位置（左上 / 右上）、停留秒数（3–10s）、样式预设（暗色卡片 / 浅色卡片 / 极简纯字）；9:16 竖屏自动适配顶部安全区避开平台遮挡；<br>③ 右侧「剪辑」Tab 补齐可编辑的「**简介 / 副标题**」输入框（默认回填 AI 分析出的精简摘要，支持手改，留空则 HUD 退化为单行标题卡），并优化 `clip.analyze` 提示词产出适合画面展示的简短副标题；<br>④ 开启章节 HUD 或响度均衡时，导出模式自动锁定为 `precise` 精确重编码并显式提示（与多段去水一致，防止 `fast` 模式静默失效）。 |
| **Q8** | 渲染方案与分批交付节奏 | **选方案 P（Pillow 高清透明 PNG + FFmpeg `overlay`）+ 两期分批交付 + Phase 2 先看 HUD 样张再接全栈** | ① Pillow 渲染真圆角、抗锯齿中文字体排版、精确自适应高度与左侧强调竖条，FFmpeg `overlay` + `fade`/`format=rgba` 合成（顺序必须先完成画幅裁剪/竖屏追踪，再叠加 HUD，最后/独立避让硬字幕）；<br>② 同一渲染函数同时服务于「导出前预览 PNG 样张」与「真实成片烧录」；<br>③ 响度均衡使用 FFmpeg `loudnorm`（与 BGM 混音顺序明确先人声均衡再压低混 BGM，或整体成片收口）；<br>④ 分批交付：**Phase 1（6 项缺陷）→ 用户实测确认并 commit → Phase 2 先跑 PoC 渲出 16:9 & 9:16 HUD 样张确认美观度 → Phase 2 全栈落地与闭环验收 → 用户确认并 commit**。 |

---

## 二、待定事项

- **Phase 3 候选（右侧精炼注释卡 / Annotation Cards）**：本轮已截取参考视频 `BV1TnCXzQE5G` 三类注释卡（`人物档案`、`大厂心法`、`后台真相`）的实帧特写供用户评估；若确认立项，另走一轮 `grill` 确定数据结构、AI 抽取审核流与双卡避让策略，复用 Phase 2 的 Pillow + FFmpeg overlay 底座。

---

## 三、施工期硬边界与协作契约

1. **AGY + DSH 协作分工（严格按 `~/.agents/team.md`）**：
   - **AGY 主控**负责：分批拆解、写 DSH 自包含派活任务卡、PoC 风险核验、**对每一批 DSH 交付执行独立代码审查与真实业务闭环实测（发现缺陷必须打回 DSH 重修，严禁未审查直接交差）**、最终验收与待用户确认后的本地 `git commit`；
   - **DSH 端（MCP `dsh-desktop`，`provider: "magpie"`）**：
     - 后端/Python/FFmpeg/Pillow/测试任务 → 派 `trae-cn/deepseek-v4.1-flash-max`（备胎 `workbuddy/deepseek-v4.1-flash`）；
     - 前端/React/CSS/动效/交互重构 → 派 `trae-cn/minimax-m4`（备胎 `workbuddy/minimax-m4`）；
     - **UI 视觉盲审门禁（`de-slop`）**：前端阶段收口前，使用全新空白只读上下文的 `trae-cn/minimax-m4`（`permissionPreset: "read-only"`, `ephemeral: true`）只看双皮肤/双视口截图 + `DESIGN.md` 打分（目标 ≥ 9/10）。
2. **代码与测试红线（`AGENTS.md` + `DESIGN.md`）**：
   - 严禁触碰 `bili_scribe/**` 与 6 份字节锁定的 `resources/prompts/*.txt`；
   - 严禁硬编码颜色（纯 `tokens.css` 语义变量），覆盖三套皮肤（`studio` / `ark` / `exhibition`）、WCAG AA ≥ 4.5:1、全页最多 4 档字号且最小 12px、双语（`zh-CN` + `en-US`）零裸中文/零裸英文枚举；
   - 若新增或改动后端 RPC（如合片导出、章节简介生成、HUD 预览），必须同步更新 `rpc_baseline.txt` 与前端 `ipc-contract`；
   - 单机同一时刻仅允许 1 个 `pytest` 进程；UI 测试截图一律写进 `tmp_path`；
   - **业务闭环验收铁律**：禁止仅凭截图/typecheck/0 报错交差；Phase 1 与 Phase 2 均须跑通真实数据/真实 FFmpeg 渲染/真实前端交互落盘闭环。
