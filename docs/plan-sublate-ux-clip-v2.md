# Sublate UI/UX 全面收敛与切片长录播 v2 · 施工方案（新对话交接蓝图）

> 依据决策档：[decisions-sublate-ux-clip-v2.md](./decisions-sublate-ux-clip-v2.md)（#1 – #13 已封板）
> 基线提交：`feat/clip-longform-bc` @ `2545873`（`main` 当前在 `87bf0e0`，施工前先与用户确认是否直接基于 `feat/clip-longform-bc` 切 `feat/sublate-ux-clip-v2` 或先合并 `main`）
> 交付纪律：4 批串行（Batch A → B → C → D）；每批交付改动说明 + 实测/截图证据后**停下等用户确认**，确认后再带显式 pathspec 执行 `git commit`。

---

## Batch A · P0 硬缺陷清零（推荐 AGY 直接落地，改动窄、见效快）

**目标**：清零全部确定性视觉/交互/文案/对比度/进度硬故障，不动大骨架。

1. **A1 · 任务中心行内按钮压字 + 路径断行畸形 + 错误缺悬浮全览**
   - [desktop/src/styles/business-pages.css](../desktop/src/styles/business-pages.css)（`.wb-jobs__actions`、`flex: 0 0 auto` 禁压缩，`.wb-job-summary` 单行省略 `overflow: hidden; text-overflow: ellipsis; white-space: nowrap`）；
   - [desktop/src/styles/m4.css](../desktop/src/styles/m4.css)（`.wb-queue__text` 设 `flex: 1 1 0; min-width: 0; overflow: hidden`）；
   - [desktop/src/panels/JobsPanel.tsx](../desktop/src/panels/JobsPanel.tsx)（`.wb-queue__error`、`.wb-job-summary` 补 `title` 悬浮全览）。
2. **A2 · `产物 无产物` 叠字修复**
   - [desktop/src/i18n/zh-CN.ts](../desktop/src/i18n/zh-CN.ts) & [desktop/src/i18n/en-US-shell.ts](../desktop/src/i18n/en-US-shell.ts) + [JobsPanel.tsx](../desktop/src/panels/JobsPanel.tsx)：有产物显示 `耗时 {duration} · 产物 {artifact}`，无产物显示 `耗时 {duration} · 无产物`（英 `{duration} · No artifact`），消除叠字。
3. **A3 · 配置处理模式按钮双加号 `+ +`**
   - [desktop/src/i18n/zh-CN.ts](../desktop/src/i18n/zh-CN.ts)（`"capture.modeDialog.add": "{label}"`）与 [desktop/src/i18n/en-US-pages.ts](../desktop/src/i18n/en-US-pages.ts) 去掉多余 `"+ "`，保留 [ModeConfigDialog.tsx](../desktop/src/pages/capture/ModeConfigDialog.tsx) 的 `<Icon icon={Plus} />`。
4. **A4 · 全站模态弹窗内下拉子菜单被盖在弹窗底下（z-index 层级倒挂）**
   - [desktop/src/styles/tokens.css](../desktop/src/styles/tokens.css) 新增/调整语义层级，确保 `--z-modal`（60/61）< 瞬态弹层（`Select` / `Popover` / `Combobox` / `ContextMenu`，如 `--z-floating-menu: 65`）< `--z-tooltip: 70` < `--z-toast: 80`；
   - 保持 [desktop/src/styles/dockview-theme.css](../desktop/src/styles/dockview-theme.css) 的 `--dv-overlay-z-index` 留在 `50` 以下（绝不盖过 modal）；
   - 实测验证：`TranscribeDialog`（模型/语言）、`ModeConfigDialog`（步骤参数）、`TopicCompileDialog` 全部可展开并点选。
5. **A5 · 字幕台选项栏与查找栏宽度错位**
   - [desktop/src/styles/business-pages.css](../desktop/src/styles/business-pages.css) 将 `.wb-subtitle-options` / `.wb-find-bar` / `.wb-pending` 纳入 `max-width: 1120px; margin-inline: auto`（Batch C 升级为混合定锚布局时同步平滑过渡）。
6. **A6 · 字幕质检默认折叠 + 左对齐 + 修重复 React key**
   - [desktop/src/pages/SubtitlePage.tsx](../desktop/src/pages/SubtitlePage.tsx) 质检区改为默认折叠、标题带计数徽章、展开内部限高滚动、内容左对齐且「定位」按钮右对齐；`key` 改为 `issue.kind + ":" + issue.segmentIds.join(",") + ":" + index`。
7. **A7 · 设置页标题栏半透明透底导致对比度崩坏**
   - [desktop/src/styles/titlebar.css](../desktop/src/styles/titlebar.css) / [SettingsPage.tsx](../desktop/src/pages/settings/SettingsPage.tsx)：设置页顶栏在无 Mica 时采用不透明 `var(--bg)` / `var(--panel)` 底色，确保三套皮肤下 `Sublate | 设置` 对比度 ≥ 4.5:1。
8. **A8 · 合并导出预检卡腰斩裁断 + 序列文件名被截断**
   - [desktop/src/pages/merge/PreflightPanel.tsx](../desktop/src/pages/merge/PreflightPanel.tsx) & [SequenceList.tsx](../desktop/src/pages/merge/SequenceList.tsx) + CSS：解除预检卡片错误限高裁切；序列左列主显文件名、完整路径放副行或 `title`。
9. **A9 · 发布台同屏字数统计口径统一 + 6 处纯图标按钮补 `title` + `22px` 按钮热区抬升**
   - [desktop/src/pages/PublishPage.tsx](../desktop/src/pages/PublishPage.tsx) 顶栏与门禁统一字数计算口径；
   - 为 `Dialog.tsx`、`Toast.tsx`、`KeymapModal.tsx`、`ModeConfigDialog.tsx`、`CapturePage.tsx`、`TranscribeDialog.tsx` 的 6 处纯图标按钮补 `title`；
   - 将任务行/流水线/波形重试 `22px` 按钮抬至 ≥ `26px`（切片 `-1 帧/+1 帧` 补清晰边框与点击热区）。

**Batch A 验收门禁**：`npm run typecheck` + `npm run build` + `check_colors.py` + 真窗/Playwright 实测验证弹窗内 `Select` 真实点选改值落参、任务行零重叠、质检折叠与跳转、合并预检无裁切。

---

## Batch B · 切片台高并发引擎 + 进度上报 + 三级章节树 + 无死上限大章（推荐 DSH 落地 + AGY 独立审查打回）

**目标**：彻底解决切片 AI 分析慢、进度卡 `0%`、片段偏短与无三级内容大纲树的问题。

### B.1 后端改动（`video_workbench/`）
1. **配置扩展**（[video_workbench/config.py](../video_workbench/config.py)）：
   - `ClipConfig` 新增：
     - `concurrency: int = 6`（范围 `1–32`，切片 AI 专用并发度）；
     - `chapter_granularity: str = "natural"`（枚举：`"compact"` 15–30 分钟 / `"long"` 30–60+ 分钟 / `"natural"` 仅按主题不限，大章无死上限）；
     - `segment_max_seconds` 支持 `0`（不限）或 `3600+`（单次窗口与异常兜底不再强截 30 分钟以下）。
2. **全系进度上报清零**（[video_workbench/app/service.py](../video_workbench/app/service.py)）：
   - `_analyze_job`、`_analyze_chunked_job`、`_highlights_job`、`_compact_job`、`_topic_job`、`_refine_rows_with_vision` 全部接入 `ctx.progress(ratio, stage=...)`：
     - 仅全片章节树：`0–5%` 准备/弹幕热度 → `5–85%` MAP 高并发逐块上报 → `85–95%` REDUCE 聚类大章 → `95–100%` 落库与吸附；
     - 一键全片：`0–45%` 章节树 → `45–70%` 并发逐章去水（若开启）→ `70–90%` 并发逐章抽高光 → `90–100%` 视觉精析。
3. **高并发 + 429 退避 + 容错/取消边界**（[video_workbench/core/clip_longform.py](../video_workbench/core/clip_longform.py) + `service.py`）：
   - 移除 `clip_longform.py:537` 的硬顶 `3`；将 MAP 分块、`_analyze_chunked_job` 里的逐章去水与逐章抽高光全部接入 [subtitle_concurrency.py](../video_workbench/core/subtitle_concurrency.py) 的 `run_batches_concurrently`（共享 429 自适应退避降速与并发上限 `cfg.clip.concurrency`）；
   - 主动取消：立即停止派发新块/章，抛 `CANCELED` 且**零覆写数据库已有候选**；
   - 单块失败：经重试仍失败记录 `warning` 并跳过该块，其余块正常归并落库并在结果 `notes` 明确提示。
4. **MAP → REDUCE 嵌套三级树与坐标硬包络**（[clip_chapters.md](../video_workbench/resources/prompts/clip_chapters.md) + `clip_longform.py` + `service.py`）：
   - MAP 产语义小节（`tier="section"`）；
   - REDUCE 按 `chapter_granularity` 聚类成嵌套大章（`chapters: [{ title, thesis, score, tags, section_ids }]`），**大章 `start_ms / end_ms` 严格由子小节最小起点到最大终点硬算**；
   - 落库沿用树形 `segment` + `parent_id` + `notes.tier`（`"chapter"` / `"section"`），短片（`single` 模式）自适应保持扁平 `segment` + `highlight`；
   - 删大章接口（`clip.delete`）扩展可选参数 `cascade: bool = False`（`false` 时子小节 `parent_id` 置 `None` 上浮保留，`true` 时级联删除未锁定子节点）；
   - 新增「多选相邻小节合大章」（建议新增 1 条极薄 RPC `clip.chapter.merge` 或复用 `clip.create` + 批量归属，**若新增 RPC 必须同步更新 `rpc_baseline.txt` 155 → 156 与 `ipc-contract.ts`**）。

### B.2 前端改动（`desktop/src/`）
1. [desktop/src/pages/clip/clip-logic.ts](../desktop/src/pages/clip/clip-logic.ts)：升级 `buildChapterTree` 支持 `segment → segment → highlight` 三级递归（含环检测 + 孤儿安全上浮 + `tier` 读取 + 短片自适应扁平）。
2. [desktop/src/pages/clip/ChapterTreeList.tsx](../desktop/src/pages/clip/ChapterTreeList.tsx)：
   - 展示三级可展开内容大纲树（大章 10–60+ 分 → 小节 2–10 分 → 高光 15–90 秒），去冗余 4 药丸过载，外显真实评分与入选理由摘要（无意义 `0` 分占位改省略或显示「未评」）；
   - 支持勾选相邻小节一键「合并为大章」、删除大章弹窗二选一（仅删大章/连同子节点删除）；
   - 任意层级（大章/小节/高光）均支持选中预览、起止微调、去水/挑高光、批量导出与 NLE 交付。
3. [desktop/src/pages/clip/AnalyzePopover.tsx](../desktop/src/pages/clip/AnalyzePopover.tsx)：默认 `stage` 改为 `"chapters"`（仅全片章节树），增加「期望大章粒度」下拉；
4. [desktop/src/pages/settings/ClipSettingsSection.tsx](../desktop/src/pages/settings/ClipSettingsSection.tsx)：暴露 `clip.concurrency`（1–32）与「期望大章粒度」配置（双语零裸中文）。

**Batch B 验收门禁**：新增/补齐后端 `pytest` 单元测试（覆盖进度单调推进、并发 > 3、单块失败跳过、取消不覆写旧候选、大章坐标硬包络、合大章与删大章双模式、短片扁平兼容）+ 前端树单测 + 真后端端到端闭环（触发分析观察 `job.updated` 进度递增非 `0%` → 树落库 → 选大章/小节导出）。

---

## Batch C · DaVinci 混合工作台架构 + 全站 UI/UX 收敛（推荐 DSH 落地 + AGY 独立审查打回）

**目标**：全面落实决策 #1/#2/#10/#11/#12 与 Handoff #1–#5，根治平铺直叙、空面板挤占与 AI 味。

1. **C1 · 右侧三联面板收为 40px 边缘图标轨 + 修底栏重复 `区内停靠`**
   - [desktop/src/layout/presets.ts](../desktop/src/layout/presets.ts) & [WorkbenchShell.tsx](../desktop/src/workspace/WorkbenchShell.tsx)：单屏默认态将任务/历史/导出队列收成右侧 36–44px 窄图标轨（运行亮进度环、失败亮红点，绝不自动弹开，点击才滑出抽屉；保留原有浮动与 Popout 能力）；
   - [desktop/src/components/StatusBar.tsx](../desktop/src/components/StatusBar.tsx)：替换右下角重复 3 个裸 `区内停靠` 为带面板名与状态计数（如 `任务 1 · 失败 1 · 队列 0`）。
2. **C2 · `业务页 | 自定义布局` 收拢至顶栏布局菜单**
   - [desktop/src/workspace/StageWorkspace.tsx](../desktop/src/workspace/StageWorkspace.tsx) & [LayoutMenu.tsx](../desktop/src/workspace/LayoutMenu.tsx)：删除页面顶部 `业务页 | 自定义布局` 分段器，在 `单屏标准 ▾` 菜单内提供「自由分屏布局」开关；进入自定义布局态时顶栏显式出现「返回业务页」按钮。
3. **C3 · 字幕台与切片台准一屏定锚（方案 C 混合骨架）**
   - **字幕台**（[SubtitlePage.tsx](../desktop/src/pages/SubtitlePage.tsx)）：
     - 顶栏压回**单层主操作条**（搜索 + 统计 + 查找替换切换 + `AI 优化 ▾` Popover + `翻译 ▾` Popover + `···` 更多菜单（整体平移/智能断句/重转录/刷新）+ 检查器开关 + 主按钮「保存」）；
     - 主体为固定视口：「上：画面预览 + 字幕逐行表 / 下：固定波形时间轴 / 右：可收起 Inspector（Tab 切换「导出」与「质检 (N)」）」；`1100×720` 窄高下安全退化不裁切；
     - **空字幕态减法**：0 段字幕时隐藏翻译/优化/查找/平移/导出/质检，只居中聚焦「立即转录字幕」。
   - **切片台**（[ClipPage.tsx](../desktop/src/pages/ClipPage.tsx)）：
     - 顶栏压回单层（`AI 生成章节树 ▾` + 主题聚合 + 新建切片 + 计数 + 检查器开关 + 导出/交付）；
     - 主体为固定视口：「上：片段预览 + 三级章节树 / 下：固定多段切片时间轴 / 右：可收起 Inspector（Tab 切换「编辑」「导出/NLE」「成片套件（竖屏/BGM/封面/文案）」）」。
4. **C4 · 全站删除常驻教学灰字（31 处 `PageSection hint` 清理）+ 其余页面页内收纳**
   - 清理 [StageWorkspace.tsx](../desktop/src/workspace/StageWorkspace.tsx) 顶部的 `拖动面板标题可分割…` 与 31 处与控件自解释重复的 `PageSection` 教学 `hint`（必要说明收进 `?` Tooltip）；
   - **素材库**（[LibraryPage.tsx](../desktop/src/pages/LibraryPage.tsx)）：主按钮改「导入本地素材」（选中未转录高亮「转录」）；归档/取消归档合并单按钮；阶段药丸仅显 `计数 > 0`（常驻「全部」+「仅看缺失文件」）；摘除底部空壳 `<ParamsPanel />`；
   - **总结台**（[SummaryPage.tsx](../desktop/src/pages/SummaryPage.tsx)）：角色说明收进角色下拉选项副文案/Tooltip；本地无弹幕源时「自动弹幕」折叠为轻量单行或隐藏；历史版本卡时间格式化为可读本地时间（不再裸露 ISO UTC）；
   - **发布台**（[PublishPage.tsx](../desktop/src/pages/PublishPage.tsx)）：上半区 4 层条压成单行状态条；门禁改为「异常优先」（默认仅显未通过/待确认项，已通过项折叠进「已通过 N 项 ▸」）；
   - **设置页**（[StylesEditor.tsx](../desktop/src/pages/settings/styles/StylesEditor.tsx) & [AsrSettingsSection.tsx](../desktop/src/pages/settings/AsrSettingsSection.tsx)）：样式页顶部 8 按钮收口为「另存为预设 + 恢复默认 + `···` 菜单」，表单删右侧输入框前重复标签；模型页去掉设置页内「可在设置中一键安装」错位文案并就近放「一键安装 CUDA」按钮。
5. **C5 · 同步更新历史 E2E 脚本适配新交互契约（决策 #10）**
   - 更新 `parity-b2/run.mjs`、`parity-b6/run.mjs`、`phase3/s3-i18n-and-mcp-ui.mjs`、`post-m6-b2/run.mjs` 等脚本：改为先点击对应 Popover/检查器/布局菜单再断言，绝不留隐藏僵尸 DOM。

---

## Batch D · 规范落盘 + MiniMax M4 空白上下文盲审 + 全量回归与打包

1. **D1 · 更新 [DESIGN.md](../DESIGN.md)**：追加第 4.1 节「10 行交互边界检查表」（来源 [sublate-ui-ux-insights-handoff.md](../../sublate-ui-ux-insights-handoff.md) 附录 A）并在第 5 节写明本次变更记录。
2. **D2 · Playwright 截图 + MiniMax M4 空白上下文看图盲审**（严格按 `de-slop` & Handoff 附录 B）：
   - 跑 Playwright 产出 `1100×720` 与 `1280×800` 受影响页面截图（落 `tmp_path`）；
   - 通过 DSH MCP 启 `trae-cn/minimax-m4`（备胎 `workbuddy/minimax-m4`，`permissionPreset: "read-only"`, `ephemeral: true`, `reasoningEffort: "high"`）只喂截图 + `repo/DESIGN.md` 做盲审（**严禁传源码/diff/修改历史/9 分门槛**）；
   - 主控以「盲审 ≥ 9/10 且关键截断/冗余清零」收工，未达标就按意见修完重截再盲审。
3. **D3 · 全量回归与本地验包**：
   - `.venv/Scripts/ruff.exe check .` & `format --check --diff .`
   - `.venv/Scripts/python.exe -m pytest tests/wb -q`（单进程独占，注意把 Git for Windows 前置进 PATH）
   - `desktop` 全量 `typecheck` / `build` / 静态守卫（`check_colors.py`、`scan_preburial.py`）与 E2E
   - `build_desktop_release.py` 重编侧车与安装包 + `accept_desktop_package.py --no-build` 本地验包（不 push、不发 Release，等用户拍板）。
