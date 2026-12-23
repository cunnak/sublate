# 切片人工挑片闭环与全站柔和动效体系 · 分批施工计划

> 依据封板决策：[decisions-clip-review-and-motion.md](./decisions-clip-review-and-motion.md)（D0–D8）
> 参考交互 Demo（已获用户确认 3 档曲线，默认 260ms）：`C:\Users\b1596\.gemini\antigravity\brain\74e4b009-e8ce-43f7-9bc6-2f1290dc6a26\sublate-motion-demo.html`
> 仓库路径：`c:\Users\b1596\Desktop\videoworkbench（dsh）\repo`
> 协作模式：AGY 原生 `/swarm`（主控 **Gemini Neon (High)** + **Helium / Neon** 分工子代理，兼顾效果与 token 消耗）

---

## 0. 全局硬闸门（两批共同遵守）

1. **先查再动**：开工前确认 `git -C repo status --short --untracked-files=no` 干净；每批交付说明与真实闭环实测证据后**停下等用户确认**，确认后再用 `git commit -m "..." -- <pathspec>` 本地存档（绝不擅自 `git push`）。
2. **零数据库迁移**：严禁修改 `video_workbench/infra/db.py`；严禁碰 `bili_scribe/**` 与 6 份字节锁 `resources/prompts/*.txt`。
3. **零新增重型前端包**：Batch 1 动效与拖拽全部基于原生 Pointer Events + FLIP + CSS `linear()` 弹簧 + `grid-template-rows: 0fr → 1fr` 实现，不安装外部拖拽/动画库。
4. **视觉与双语规范**：纯 `tokens.css` 语义变量（零硬编码 `#RRGGBB`/`rgb()`/`rgba()`）、三皮肤 `studio / ark / exhibition` 全成立、最小字号 12px、零原生 `<select>`、全量 `zh-CN` + `en-US` 零裸中文。
5. **测试纪律**：单机同时仅 1 个 `pytest` 进程（`.venv/Scripts/python.exe`）；UI 截图一律落 `tmp_path`；严禁仅靠 typecheck/build 交差。

---

## 一、Batch 1：Q 弹拖拽 + 全站柔和微弹动效体系（纯前端独立闭环）

### 1.1 目标与核心规格（D3 / D7 / D8）

- **3 档弹簧曲线进入设置页（D8）**：
  - 位置：设置页「外观」页签（[SettingsPage.tsx](../desktop/src/pages/settings/SettingsPage.tsx)），紧邻「减弱动效」。
  - 选项：`crisp`（超克制 210ms）/ `balanced`（推荐微弹 260ms，**默认**）/ `bouncy`（稍柔 Q 弹 330ms）。
  - 统一收口到 [desktop-prefs.ts](../desktop/src/system/desktop-prefs.ts)：`bootstrapDesktopShell()` 开机首帧即同步 `data-motion-preset`、`data-motion`（`reduced`/`full`）与 `data-reduce-motion`（`true`/`false`），**彻底修复既有缺陷**（旧代码 `SettingsPage.tsx` 写 `data-motion="reduced"` 而 `motion.css` 只监听 `:root[data-reduce-motion="true"]` 且仅挂载设置页才生效）。
  - CSS 曲线真源：与已验收的 `sublate-motion-demo.html` 三档 `linear()` 弹簧参数保持一致，落入 [tokens.css](../desktop/src/styles/tokens.css) 与 [motion.css](../desktop/src/styles/motion.css)。
- **4 组动效覆盖（D7）**：
  1. **物理微弹重排（共享零依赖 Hook：`desktop/src/components/ui/use-flip-reorder.ts`）**：
     - [ModeConfigDialog.tsx](../desktop/src/pages/capture/ModeConfigDialog.tsx) 步骤轨：拖过合法槽位时其他卡片实时 FLIP 弹簧让位、原位虚线占位、浮动卡片跟手并在松手时弹簧落位到目标槽；违反依赖时拒绝让位 + 红边提示 + 松手回弹轻颤；点击 `↑/↓` 按钮与增删步骤共享同款 FLIP 补位。
     - [MergePage.tsx](../desktop/src/pages/MergePage.tsx)（及 [CapturePage.tsx](../desktop/src/pages/CapturePage.tsx) 待合并清单如适用）：升级同款 Pointer 拖拽 + `↑/↓` 按钮 FLIP 微弹让位。
  2. **抽屉与折叠平滑开合**：
     - [GlobalPanelHost.tsx](../desktop/src/panels/GlobalPanelHost.tsx)：右侧全局工具抽屉（任务 / 历史 / 导出队列）柔滑滑入与收起（避免卸载闪断，支持过渡收起态）。
     - [PipelineCard.tsx](../desktop/src/panels/jobs/PipelineCard.tsx) 步骤列表、[StepInspector.tsx](../desktop/src/pages/capture/StepInspector.tsx) 高级参数、[ClipFold.tsx](../desktop/src/pages/clip/ClipFold.tsx) 折叠区：采用平滑高度开合（`grid-template-rows: 0fr → 1fr` + 透明度过渡）。
  3. **选中指示与切换跟随**：
     - [WorkbenchShell.tsx](../desktop/src/workspace/WorkbenchShell.tsx) 顶栏阶段导航（`wb-topbar__stages`）微弹滑块跟随；页内分段切换与步骤检查器切换轻柔过渡。
  4. **浮层与按压微反馈**：
     - Dialog / Popover / Select / ContextMenu / Toast 统一升级到微弹阻尼曲线；主次按钮补克制按压反馈（`scale(0.98)`）。
- **零动画禁区（绝不触碰）**：视频播放、波形时间轴拖动/缩放、字幕实时编辑、高频帧步进；「减弱动效」开启或系统 `prefers-reduced-motion: reduce` 时全站即时降级为 `0.01ms` 无动画。
- **同步文档**：更新 [DESIGN.md](../DESIGN.md) 第 4.8 条与第 5 节变更记录。

### 1.2 Swarm 分工建议（Batch 1，文件独占零冲突）

| Worker | 模型与思考档位 | Workspace | 独占写范围 |
|---|---|---|---|
| `coordinator`（主控） | **Gemini Neon (High)** | 主工作区 | 派单、审查代码、整合合流、组织验收与向用户交付 |
| `motion-core` | **Gemini Helium (Medium)** | `share` | `desktop/src/styles/tokens.css`、`desktop/src/styles/motion.css`、`desktop/src/system/desktop-prefs.ts`、`desktop/src/pages/settings/SettingsPage.tsx`、`desktop/src/components/ui/use-flip-reorder.ts`（新建）、`desktop/src/i18n/zh-CN.ts`、`desktop/src/i18n/en-US-pages.ts`、`desktop/src/i18n/en-US-shell.ts` |
| `motion-surfaces` | **Gemini Neon (Medium)** | `share` | `desktop/src/pages/capture/ModeConfigDialog.tsx`、`desktop/src/pages/capture/StepInspector.tsx`、`desktop/src/pages/MergePage.tsx`、`desktop/src/pages/CapturePage.tsx`（仅待合并清单）、`desktop/src/workspace/WorkbenchShell.tsx`、`desktop/src/panels/GlobalPanelHost.tsx`、`desktop/src/panels/jobs/PipelineCard.tsx`、`desktop/src/pages/clip/ClipFold.tsx`、`desktop/src/styles/business-pages.css`、`desktop/src/styles/workspace.css`、`desktop/src/styles/dock-panels.css`、`desktop/src/styles/controls.css`、`DESIGN.md` |
| `qa-batch1` | **Gemini Helium (High)** | `inherit`（只读/跑测） | 静态检查 + 单测 + 构建 + 真界面/Electron 实测脚本验证 + 三皮肤与减弱动效核验 |

*注：`motion-surfaces` 依赖 `use-flip-reorder.ts` 接口签名，主控在派单前先把 `use-flip-reorder.ts` 的 TS 接口契约写进两份 brief（或先让 `motion-core` 落地再合流），确保零接口漂移。*

### 1.3 Batch 1 验收门禁（必须实测，禁止仅凭 build 交差）

1. `cd repo/desktop && npm run typecheck && npm run test && npm run build` 全部通过（0 error）。
2. **真实交互闭环验证**（Electron / Playwright 实跑并留截图证据于 `tmp_path`）：
   - 设置页「外观」可切换 3 档动效手感（默认 `balanced` 260ms），刷新/重启后 `document.documentElement.dataset.motionPreset` 持久化生效；
   - 开启「减弱动效」后 `data-motion="reduced"` 与 `data-reduce-motion="true"` 同步生效且重启保留，全站过渡立即归零；
   - 打开「配置处理模式」弹窗：拖拽步骤 6 到 7 时卡片实时让位、顺序更新且不闪白；故意将下游步骤拖到前置依赖前时被拦截、拒绝让位并提示错误原因；点击 `↑/↓` 正常重排；
   - `MergePage` 合并列表支持拖拽重排并改变导出顺序；
   - 顶栏阶段滑块切换位置准确（含窄窗缩放不偏位）、右侧工具抽屉平滑开合、折叠区正常展开收起；
   - `studio / ark / exhibition` 三皮肤对比检查无硬编码色、无对比度回归。
3. **停下向用户交付 Batch 1 证据，获确认后再提交 Git，随后启动 Batch 2。**

---

## 二、Batch 2：切片「AI 分析 → 人工挑片 → 下游显式接管」全栈闭环

> **前置条件**：Batch 1 已获用户确认并完成 Git commit，工作区干净。

### 2.1 目标与核心规格（D1 / D2 / D4 / D5 / D6）

#### 后端与契约（`video_workbench/**` + `shared/ipc-contract.ts`）
1. **显式 `scope` 值（D1 + D5-3a）**：
   - 在 [task_modes.py](../video_workbench/core/task_modes.py) `MODULE_SPECS` 中，所有受切片候选范围控制的下游模块（`clip.compact`、`clip.highlights`、`clip.refine`、`clip.copy`、`clip.cover`、`clip.chapters.text`、`clip.export`、`clip.deliver`）新增显式 scope 选项：
     - `picked`：「跟随人工挑片（仅已选）」
     - `picked_with_highlights`：「跟随人工挑片（含派生高光）」（适用于可消费高光的模块：`clip.refine`、`clip.copy`、`clip.cover`、`clip.export`、`clip.deliver`）
   - 重构 `_resolve_clip_scope()`：
     - **不再静默吞并用户指定的非 `picked` 范围**！若某步骤显式配置为 `all` / `chapters` / `highlights` / `top_5` 等，即使前面经过 `clip.review` 也按该步所选全片规则执行；
     - 若配置为 `picked`：仅取 `state["selected_candidate_ids"]` 中存在且满足 `eligible_kinds` 的子集；
     - 若配置为 `picked_with_highlights`：取 `selected_candidate_ids` 并集 `generated_highlight_ids`（按 `eligible_kinds` 过滤）；
     - 兼容老模式：老模式若存在 `clip.review` 且步骤未显式写入新 `scope`（空串/未保存过），按既有语义兼容或在校验层给出清晰迁移逻辑，不破坏任何已有自定义模式。
   - **类型不匹配处理（D5-2a）**：如勾选的全是高光而下游有 `clip.compact`（仅支持 `segment`），0 匹配时该步标 `skipped` 并落清晰原因（`已挑片段不含章节，章节自动去水已跳过`），**绝不阻断**后续 `clip.refine / copy / export / deliver`。
2. **重启自动恢复待挑片态（D4，零 DB 迁移）**：
   - 在 `enter_waiting_review()` 落库 `wb_job.result_json` 时，一并持久化恢复所需最小上下文（`pending_reviews` 含 `review_id`、`project_id`、`post_steps`、`state`、`mode_id`、`collection_title`、`out_dir`、`skip_existing`、`force_rerun`）。
   - 修改启动恢复链（`video_workbench/infra/repo.py` `job_mark_interrupted` 与 `video_workbench/app/jobs.py` / `task_modes.py` 初始化）：
     - 豁免 `type == "pipeline.run"` 且 `result_json` 中 `waiting_review == true` 的父任务，**不把它标成 `failed / INTERRUPTED`**；
     - `PipelineCoordinator` 初始化时扫描库中仍处于 `waiting_review == true` 的 `pipeline.run` 父任务，自动重建内存 `self._runs` 与 `self._pending_reviews`（跳过源项目已被删除的孤儿项，改标 canceled/failed），并正常响应 `task_mode.pending_reviews`、`task_mode.confirm_review`、`task_mode.cancel_review`。
   - 核验 `clip.review` 在内置模式 `longform_to_nle` 中的下游步骤 `scope` 同步设为 `picked`，与配置器一致。

#### 前端配置器与切片台运行态（`desktop/src/**`）
1. **配置器自动联动与右栏升级（D1 + D5-1a）**：
   - [capture-logic.ts](../desktop/src/pages/capture-logic.ts)：
     - 新增纯函数 `syncPickedScopes(steps, modules)`：新增/移入 `clip.review` 或在其后添加下游切片步骤时，自动将未手动覆盖的下游步骤 `scope` 设为 `picked`；删除 `clip.review` 或把某步拖到 `clip.review` 前方时，将 `picked` / `picked_with_highlights` 自动回退该模块默认 scope 并返回提示消息。
     - `resolveParamOptions`：仅当当前步骤位于 `clip.review` 之后时，在 `scope` 下拉中置顶展示「跟随人工挑片（仅已选）」与「跟随人工挑片（含派生高光）」。
   - [ModeConfigDialog.tsx](../desktop/src/pages/capture/ModeConfigDialog.tsx) & [StepInspector.tsx](../desktop/src/pages/capture/StepInspector.tsx)：
     - 步骤卡摘要清晰显示「作用范围 跟随人工挑片」（配轻量语义徽标），右栏检查器为 `clip.review` 展示**当前将接管的下游步骤链**及类型说明（不再是空壳提示框）。
2. **运行态全局发现 + 切片台沉浸式挑片工作条（D2 + D6）**：
   - [WorkbenchShell.tsx](../desktop/src/workspace/WorkbenchShell.tsx)：订阅 `task_mode.pending_reviews` / `task_mode.waiting_review`，当有待挑片项时在顶栏「切片台」导航按钮上显示克制的数字角标（点击直达首个待挑片项目）。
   - [PendingReviewBanner.tsx](../desktop/src/pages/clip/PendingReviewBanner.tsx) & [ClipPage.tsx](../desktop/src/pages/ClipPage.tsx)：
     - 升级为完整挑片工作条：实时展示**已勾 X 章 + Y 高光**、**后续将执行步骤链**及**预计跳过提示**（例如仅勾高光时提前标出「章节自动去水将跳过：仅支持章节」）；
     - 新增「**仅看已勾**」筛选开关，确认放行前可一键核对清单；
     - 明确支持暂停态内调整入出点、删除废片、手动新建切片后直接勾选放行；
     - 多集批次存在多条待挑片项时，确认当前条后自动提示并提供一键「切到下一条待挑片项目」动作。

### 2.2 Swarm 分工建议（Batch 2，文件独占零冲突）

| Worker | 模型与思考档位 | Workspace | 独占写范围 |
|---|---|---|---|
| `coordinator`（主控） | **Gemini Neon (High)** | 主工作区 | 锁定前后端契约、协调合流、独立审查与端到端闭环把关 |
| `review-backend` | **Gemini Neon (High)** | `share` | `video_workbench/core/task_modes.py`、`video_workbench/infra/repo.py`、`video_workbench/app/jobs.py`、`video_workbench/app/service.py`（如启动初始化需要）、`tests/wb/test_clip_review_v2.py`（新建） |
| `review-frontend` | **Gemini Neon (Medium)** | `share` | `desktop/shared/ipc-contract.ts`、`desktop/src/pages/capture-logic.ts`、`desktop/src/pages/capture/ModeConfigDialog.tsx`、`desktop/src/pages/capture/StepInspector.tsx`、`desktop/src/workspace/WorkbenchShell.tsx`、`desktop/src/pages/clip/PendingReviewBanner.tsx`、`desktop/src/pages/ClipPage.tsx`、`desktop/src/styles/business-pages.css`、`desktop/src/i18n/zh-CN.ts`、`desktop/src/i18n/en-US-pages.ts`、`desktop/src/i18n/en-US-shell.ts` |
| `qa-batch2` | **Gemini Helium (High)** | `inherit` | 独立审查 diff、单进程跑 pytest 定向 + 相关回归、前端 typecheck/test/build + 全栈真实业务闭环验收 |

### 2.3 Batch 2 验收门禁（真实端到端业务闭环）

1. **后端测试（单进程）**：
   - `.venv/Scripts/python.exe -m pytest tests/wb/test_clip_review_v2.py -q` 及既有 `task_mode` 相关测试全绿；
   - `.venv/Scripts/ruff.exe check video_workbench tests/wb` 与 `format --check` 全绿；
   - 核对 `tests/wb/rpc_baseline.txt`（未新增 RPC 则不变，若改动必同步）。
2. **前端测试**：
   - `cd repo/desktop && npm run typecheck && npm run test && npm run build` 全绿（`capture-logic.ts` 补齐 `syncPickedScopes` 单测）。
3. **端到端业务闭环必测 4 条**：
   - ① 配置器放 `clip.review` 后，下游步骤自动显示「跟随人工挑片」；移走/删除后自动回退并提示；手动把某步切回「全部」时后端真的执行全片而不被静默吞并；
   - ② 流水线跑到 `clip.review` 暂停 → **重启服务实例（重新实例化 `WorkbenchService`）** → 验证 `task_mode.pending_reviews` 原样恢复，父任务未被标 `INTERRUPTED`；
   - ③ 在切片台暂停态修改候选边界/新建候选 + 勾选 1 条高光（不勾章节）→ 横幅实时提示「章节自动去水将跳过」→ 点确认放行 → 验证 `clip.compact` 标记 `skipped` 且不阻断，`clip.refine / copy / export` **仅对所挑的 1 条候选执行并真实落盘**；
   - ④ 多集 2 个项目均停在 `clip.review` → 确认第 1 个后界面提示切往第 2 个待挑片项目。
4. **停下向用户交付 Batch 2 证据，获确认后提交 Git。**
