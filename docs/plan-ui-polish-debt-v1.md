# Sublate UI 历史债清零与防复发原语（Route B）· 3 批施工计划

> 依据决策：[decisions-ui-polish-debt-v1.md](./decisions-ui-polish-debt-v1.md)（D0–D6）
> 协作分工：AGY 主控（规划 / 独立代码审查 / 真实业务闭环与看图复核 / 确认后提交）+ DSH 单智能体串行施工（`reuseKey: "sublate-ui-debt-v1"`，`magpie` / `group/kimi-k32-main`，`reasoningEffort: "high"`）。

---

## Batch 1：防复发原语 + 全站刷新动画闭环 + 减弱动效收口（D1 + D2）

### 范围与文件清单
- `desktop/src/components/ui/RefreshButton.tsx`（新增）+ `desktop/src/components/ui/index.ts`（导出）
- `desktop/src/components/BiliAccountCard.tsx`（`bili-auth-refresh` 刷新状态 + `bili-qr-generate` 刷新二维码接入 `useRefreshSpin`）
- `desktop/src/pages/SubtitlePage.tsx`（2 处 `subtitle-refresh` 补齐 `refreshSpin.trigger(...)`）
- `desktop/src/pages/OnboardPage.tsx`（`onboard-retry` 补齐 `refreshSpin.trigger(load)`）
- `desktop/src/pages/business-shared.tsx`（`useAsyncData.reload()` 返回 `Promise<void>`，异步慢刷新期间持续转圈直至 settle）
- `desktop/src/system/desktop-prefs.ts`、`desktop/src/components/ui/refresh-spin.ts`、`desktop/src/styles/motion.css`（统一单一减弱动效属性 `data-motion="reduced"`，删除 `data-reduce-motion` 冗余双写）
- `desktop/src/styles/business-pages.css`、`desktop/src/styles/m4.css`、`desktop/src/styles/workspace.css`（合并 4 份重复旋转 `@keyframes` 为单一 `@keyframes wb-rotate-360`；确认 `BiliAccountCard` 刷新按钮禁用态旋转清晰可见）
- `desktop/tests/unit/unit-checks.mjs`（更新减弱动效断言 + 新增全站刷新按钮防空壳/防漏接静态守卫测试）

### 验收标准
1. `cd desktop && npm run typecheck && npm test` 全绿，且新静态守卫覆盖全部 `.tsx`（能抓到 `useRefreshSpin` 0 次 `trigger` 和漏接 `RefreshCw` 按钮）。
2. `cd desktop && npm run build` 通过。
3. 真实浏览器（Playwright + mock/真 RPC 慢延迟 800ms）实测：`BiliAccountCard`（刷新状态 & 刷新二维码）、`SubtitlePage`（两处刷新）、`OnboardPage`（重新检测）点击后图标真实挂载 `.wb-refresh-spin`，请求返回且满 500ms 后自动摘除；开启减弱动效（`data-motion="reduced"`）后不转但动作照常执行。
4. `tokens.css` 之外硬编码色值保持 0。

---

## Batch 2：高优 P1 交互与逻辑债（D3 + D4 + D5 部分）

### 范围与文件清单
- `desktop/src/panels/JobsPanel.tsx`、`desktop/src/panels/jobs/PipelineCard.tsx`、`desktop/src/styles/business-pages.css`、`desktop/src/i18n/{zh-CN,en-US-pages,en-US-shell}.ts`：
  - 顶部 10 个筛选 Tab 收口为单行高频 Tab +「更多」Popover（340px 宽度不折行、底线不穿插）；
  - 多集流水线父卡头仅保留模式名与总进度，项目名归子组行；
  - 展开步骤内「去切片台挑选」按钮降级为次级描边高对比样式。
- `desktop/src/pages/capture/ModeConfigDialog.tsx`、`desktop/src/pages/CapturePage.tsx`、`desktop/src/i18n/{zh-CN,en-US-pages}.ts`：
  - 脏草稿（未保存改动）点 `×` / ESC / 遮罩关闭时弹轻量二次确认：放弃改动回源模式 / 保留作本次临时流程 / 继续编辑。
- `desktop/src/pages/ClipPage.tsx`、`desktop/src/pages/business-shared.tsx`：
  - 跨项目切换时 `useAsyncData` / `ClipPage` 按当前 `projectId` 隔离载荷，杜绝上一项目 `durationMs` 残留；
  - B 站章节 16 字上限计数与红字告警仅对 `selected.kind === "segment"` 生效；
  - 挑片工作条激活时收敛下方重复的「已选 N 段」计数。
- `desktop/tests/unit/unit-checks.mjs`（补纯逻辑单测：Tab 分组逻辑、章节 16 字规则按 `kind` 判定、跨项目载荷隔离）。

### 验收标准
1. `npm run typecheck && npm test && npm run build` 全绿。
2. Playwright 实测三项闭环：
   - 340px 抽屉内 `jobs-tabs` 单行零折行 + 更多菜单切换筛选真实生效；
   - `ModeConfigDialog` 改步骤未保存点 `×` 弹确认框，测「放弃回源」「保留临时」「继续编辑」三条支路；
   - 切片台切换项目片长不残留旧值、选中 `highlight` 标题 >16 字不爆红而 `segment` >16 字正常提示。
3. 产 `1100×720` / `1280×800` 截图（`tmp_path`），由 AGY 独立看图复核。

---

## Batch 3：设置页规范对齐 + 盲审 5 条新债 + 切片台导出/NLE + 跨页边角一致性（D5 剩余 + D6）

### 范围与文件清单
- `desktop/src/pages/settings/SettingsPage.tsx`、`desktop/src/styles/business-pages.css`、`desktop/src/styles/tokens.css`：
  - 外观页与「下载与网络」页同类设置项收拢至 `.styles__group` 统一分组容器（组内 `1px solid var(--line)` 分隔，令 1100×720 下「保存下载设置」落入首屏）；
  - 「下载与网络」相邻清理按钮统一文案为「清除」（消除 `YouTube cookies.txt` 的 `清空` vs `yt-dlp` 的 `清除` 混用）；
  - 「界面语言」分段按钮右对齐；
  - `.settings-skin[data-active="true"]` 改为 `border-color: var(--accent)`（修复 Studio 暖橙色描边）；
  - 增强 `exhibition` 浅色皮肤输入框背景/描边对比度（仍守 WCAG AA ≥ 4.5:1 与纯 token）。
- `desktop/src/pages/SubtitlePage.tsx`、`desktop/src/panels/TimelinePanel.tsx`、`desktop/src/pages/OnboardPage.tsx`、`desktop/src/styles/onboard.css`、`desktop/src/styles/timeline.css`、`desktop/src/components/WaitingReviewCards.tsx`、`desktop/src/App.tsx`、`desktop/src/pages/capture/ModeConfigDialog.tsx`（2026-12-24 两轮盲审补录 7 项）：
  - 时间轴右端增加内边距，防末端刻度（如 `30:00`）裁切为 `30`；
  - 弱化时间轴「吸附」toggle 视觉权重，不与右栏实心蓝「开始导出」争单屏主按钮；
  - 精简无视频源预览区的嵌套边框；优化右侧 Inspector 展开时字幕「文本」列宽度占比防过早截断；
  - 首次启动向导右栏按内容收高减少大块留白，缺失依赖时提供显式修复按钮（不再仅藏在「高级」纯文本链中）；
  - 修复 `WaitingReviewCards`：当用户已在 `#/clip` 查看当前待挑片项目时自动隐身，不再在右下角挂「去切片台挑选」遮挡时间轴；
  - `ModeConfigDialog` 关闭确认卡「放弃改动」改用危险态按钮样式与「保留为临时流程」拉开破坏性操作层级。
- `desktop/src/pages/ClipPage.tsx`、`desktop/src/pages/clip/BgmControls.tsx`、`desktop/src/panels/NleDeliveryPanel.tsx`、`desktop/src/i18n/{zh-CN,en-US-pages}.ts`：
  - 非 9:16 时「竖屏构图」折叠头置灰或单行轻量提示，取消 86px 空占位；
  - NLE 通道仅保留 1 枚主「推荐」徽标；
  - 精简文件名 placeholder 防截断丢右括号；「清除 BGM」改为明确次级/幽灵按钮；
  - 统一切片台时间码三场景格式口径。
- `desktop/src/workspace/WorkbenchShell.tsx`、`desktop/src/pages/LibraryPage.tsx`、`desktop/src/pages/MergePage.tsx`：
  - 顶栏命令面板胶囊按平台显示 `Ctrl K`（Windows/Linux）或 `⌘ K`（macOS）；
  - 素材库右栏操作按钮统一视觉层级与排布不孤行；
  - 合并页长路径展示去重文件名。
- `docs/backlog-ui-polish-debt.md`（逐项核销状态与对应提交记录）。

### 验收标准
1. `npm run typecheck && npm test && npm run build` 全绿，且 `tokens.css` 外硬编码色值 = 0。
2. Playwright 实测三皮肤（`studio` / `ark` / `exhibition`）截图（`1100×720` & `1280×800`，落 `tmp_path`）+ 端到端交互闭环（设置页切换皮肤/语言、切片台 16:9 vs 9:16 切换、Windows 下顶栏显示 `Ctrl K`、素材库/合并页渲染）。
3. 独立视觉盲审 + AGY 亲自看图终审通过后停下等确认，再按显式 pathspec 提交。
