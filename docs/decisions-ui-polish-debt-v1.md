# Sublate UI 历史债清零与防复发原语（Route B）· 决策记录

> 状态：**已确认封板（D0–D6）**
> 日期：2026-12-24
> 基线提交：`4c05c86`（`chore(release): bump version to 1.7.1 and update CHANGELOG`）
> 关联既有决策：[DESIGN.md](../DESIGN.md)、[AGENTS.md](../AGENTS.md)、[backlog-ui-polish-debt.md](./backlog-ui-polish-debt.md)、[decisions-clip-review-and-motion.md](./decisions-clip-review-and-motion.md)、[decisions-sublate-bugfix-v4.md](./decisions-sublate-bugfix-v4.md)

---

## 一、已确认决策（D0–D6）

| 编号 | 议题 | 结论 | 理由 |
|---|---|---|---|
| **D0** | 路线选择与施工模式 | 采用 **路线 B（表层 UI 债清零 + 防复发原语，分 3 批串行）**；由 **AGY 主控封板计划与独立审查实测 + DSH 单智能体串行施工**（工作区 `videoworkbench`，稳定复用会话 `reuseKey: "sublate-ui-debt-v1"`，模型 `magpie` / `group/kimi-k32-main` 锁 `reasoningEffort: "high"`，429 自动跨家族降级 `group/ds-v41-main` → `group/minimax-m4-main`，`permissionPreset: "workspace-write"`、`planMode: false`、`interactionMode: "auto-approve"`）。每批验收后停下等用户确认，再按显式 pathspec 本地 `git commit`。 | 一次清零用户可见的全部既有 UI/交互毛刺，并补齐防复发组件原语与静态守卫，同时避免大拆 4,833 行 CSS / 1,800 行大页带来的纯重构回归风险。 |
| **D1** | 刷新按钮动画缺陷与防复发原语 | ① 修复 `BiliAccountCard.tsx`（`刷新状态` 与 `刷新二维码` 一并接入 `useRefreshSpin`）、`SubtitlePage.tsx`（2 处 `subtitle-refresh` 补齐 `refreshSpin.trigger(...)`）与 `OnboardPage.tsx`（`onboard-retry` 补齐 `refreshSpin.trigger(load)`）；<br>② 封装共享 `<RefreshButton>`（内置 `useRefreshSpin` + `RefreshCw` + `spinClassName` + `trigger`），并让 `useAsyncData.reload()` 返回 `Promise<void>`，确保异步慢刷新持续转至 settle 且至少转满一圈 500ms；<br>③ 在 `desktop/tests/unit/unit-checks.mjs` 新增**源码静态守卫**：凡调用 `useRefreshSpin` 的 `.tsx` 必须存在 `.trigger(`，凡渲染刷新图标 `RefreshCw` 的刷新按钮必须走 `<RefreshButton>` 或 `useRefreshSpin` + `trigger`（显式豁免纯状态指示如 `JobsPanel` 图标与 `DownloadAdvancedSection` 安装中 spinner）。 | 根治「写了 hook 没调 trigger」空壳与新加组件漏接动画反复复发的问题，把人工纪律变成组件原语 + 单测门禁。 |
| **D2** | 减弱动效属性与旋转 keyframes 收口 | 按 `anti-entropy`（delete-first）收口：`<html>` 减弱动效唯一权威属性收口为 `data-motion="reduced"`（默认 `full`），移除 `data-reduce-motion` 冗余双写（同步清理 `desktop-prefs.ts`、`motion.css`、`refresh-spin.ts` 及 `unit-checks.mjs`）；合并 `wb-page-spin` / `wb-refresh-spin` / `wb-drop-spin` / `wb-rail-spin` 4 份重复 `@keyframes` 为单一 `@keyframes wb-rotate-360`（保留各语义类周期，如刷新 500ms、加载 900ms）。 | 全仓无外部/Python 契约依赖 `data-reduce-motion`，收口为单一真源避免后续动效改动继续分叉。 |
| **D3** | 任务中心抽屉去噪与层级收口 | ① `JobsPanel.tsx` 顶部 10 个状态/类别筛选 Tab 收口为单行高频项 +「更多」Popover，保证 340px 抽屉宽度下零折行；<br>② `PipelineCard.tsx` 多集流水线父卡头仅展示模式名与总进度，具体项目名归子组行，消除父子重复；<br>③ 展开步骤内「去切片台挑选」降级为次级高对比描边按钮，遵守 `DESIGN.md §3` 单屏最多 1 枚实心主按钮规则。 | 根除 340px 抽屉内 Tab 折两行底线穿插、标题冗余与主按钮抢焦点问题。 |
| **D4** | 模式配置弹窗未保存关闭心智 | `ModeConfigDialog.tsx` 编辑态存在未保存改动时，点击 `×` / 按 ESC / 点遮罩关闭，一律弹出轻量二次确认，提供明确三选一：**「放弃改动（回源模式）」/「保留为本次临时流程」/「继续编辑」**（无改动时直接关闭不打扰）。 | 明确分离「回退到源模式」与「本次临时试跑草稿」，消除静默残留草稿带来的心智冲突。 |
| **D5** | 切片台状态同步、章节字数规则与导出细节 | ① 解决跨项目切入切片台偶发源片片长滞留：`useAsyncData` 在依赖变更或 `ClipPage` 校验载荷归属 `projectId` 时不再沿用上一项目的 `durationMs`；<br>② 16 字 B 站章节标题上限红字告警仅对 `selected.kind === "segment"` 生效，高光（`highlight`）不触发误报；<br>③ 挑片工作条激活时收敛下方候选工具条重复的「已选 N 段」计数；<br>④ 16:9 画幅下「竖屏构图」折叠块收窄为置灰头或单行轻提示（不再展开 86px 无控件空块）；NLE 仅保留 1 枚主「推荐」徽标；精简文件名 placeholder 防截断丢右括号；「清除 BGM」改为规范幽灵/次级按钮；按「源片总长 / 精确毫秒 / 帧时间码」统一时间码格式口径。 | 消除真实状态误报（片长错乱、高光红字误报）和冗余信息噪音。 |
| **D6** | 设置页规范对齐、盲审新债与跨页边角一致性 | ① **设置页同组 1px 分隔与文案统一**：除「外观」页签外，「下载与网络」页签同类设置项一并合进 `.styles__group` 统一分组容器（组内 `1px solid var(--line)` 分隔，收紧纵间距令 1100×720 首屏露出「保存下载设置」）；「界面语言」分段按钮移至卡片右侧对齐；统一「下载与网络」相邻清理按钮文案为「清除」（消除 `清空`/`清除` 混用）；<br>② **皮肤对比度与选卡修复**：`business-pages.css` 中 `.settings-skin[data-active="true"]` 由 `var(--ember)` 改为 `var(--accent)`（修复 Studio 暖橙色描边）；微调 `exhibition` 浅色皮肤输入框与边框层次；<br>③ **盲审新挖真债（Batch 1/2 两次盲审合计 7 项）**：字幕台时间轴右端增加安全内边距防末端刻度（如 `30:00`）裁成 `30`；弱化时间轴「吸附」切换按钮视觉权重避免与右栏实心蓝「开始导出」争主按钮；精简无视频源预览嵌套边框并优化 Inspector 展开时字幕「文本」列宽度占比；首次启动向导右栏按内容收高去大面积空旷，缺失依赖时突出直接修复操作按钮；修复 `WaitingReviewCards` 在用户已处于 `#/clip` 查看当前待挑片项目时仍常驻右下角遮挡时间轴的问题；`ModeConfigDialog` 关闭确认卡「放弃改动」改为危险态视觉区分；<br>④ **跨页边角**：Windows/Linux 顶栏命令面板胶囊显示 `Ctrl K`（仅 macOS 显示 `⌘ K`）；素材库右栏操作按钮统一层级与排布不孤行；合并页路径展示去重文件名。 | 对齐 `DESIGN.md` 规范与三皮肤（`studio` / `ark` / `exhibition`）成品一致性，并消化 Batch 1/2 两轮空白上下文盲审实测挖出的 7 条真债。 |

---

## 二、硬边界（全 3 批不可逾越）

1. **不动后端不可变资产**：本次 3 批均聚焦 `desktop/` 与文档；严禁修改 `bili_scribe/**`、`video_workbench/resources/prompts/*.txt` 与 vendored 锁定文件。
2. **严守 `DESIGN.md` 视觉红线**：`tokens.css` 之外**零硬编码颜色**（`#...`/`rgb()`/`rgba()`），`backdrop-filter: none`，三皮肤（`studio` / `ark` / `exhibition`）全覆盖，全页最多 4 档字号且最小 12px，中英双语（`zh-CN` / `en-US`）同步补齐。
3. **非目标（显式排除）**：本轮不拆 4,833 行 `business-pages.css` / `m2/m4/m5.css`、不重构大页面文件架构，控制回归面。
4. **验收与提交纪律**：每批交付必须通过 `npm run typecheck`、`npm test`、Playwright 真实交互闭环与 `1100×720` / `1280×800` 截图核验（截图写 `tmp_path` 不碰 `docs/screenshots/**`），由 AGY 独立审查复核后停下等用户确认，再按显式 pathspec 执行本地 `git commit`（不误收未跟踪的 `evidence/` 与日志，不自动 `git push`）。
