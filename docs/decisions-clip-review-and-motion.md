# 切片人工挑片闭环与全站柔和动效体系 · 决策记录

> 状态：**已全部确认封板（D0–D8）**
> 拷打强度：4 档（深挖：主动寻找风险、遗漏和边界情况，两轮对齐 + Demo 手感确认）
> 记录方式：结论 + 理由
> 日期：2026-12-23
> 关联既有决策：[decisions-task-modes-v2.md](./decisions-task-modes-v2.md)、[DESIGN.md](../DESIGN.md)

---

## 一、已确认决策（D0–D7）

| 编号 | 领域 | 议题 | 结论 | 理由 |
|---|---|---|---|---|
| **D0** | 协作节奏 | 拷打强度与决策记录方式 | **4 档（深挖）+ 落盘决策记录（`docs/decisions-clip-review-and-motion.md`）** | 横跨全站前端动效物理系统与处理模式前后端作用域契约，需提前暴露边界并在施工前封板留档。 |
| **D1** | 切片作用域契约 | `clip.review` 后下游步骤的作用范围心智模型 | **选 B：将「跟随人工挑片（`picked`）」作为显式 `scope` 选项（有前置 `clip.review` 时默认选中），允许某一步特意脱离挑片按全片规则运行** | 彻底消除配置器显示「全部/仅高光」却被后端静默覆盖的割裂，同时保留单步独立作用于全片的灵活性；老模式无 `clip.review` 时行为 100% 不变。 |
| **D2** | 挑片台交互范围 | 暂停等待人工挑片时允许在切片台执行的操作 | **支持 1 + 2：勾选/取消勾选 AI 候选 + 暂停态内微调入出点、删除废片、手动新建候选并一并勾选放行** | 真实长录播挑片常伴随微调边界与补切；后端 `confirm_review` 校验实时数据库 ID，天然兼容编辑后勾选。 |
| **D3** | 动效手感与交付节奏 | 拖拽与全站动效风格、Demo 验证与拆批顺序 | **微弹克制（Linear / Craft 物理手感，轻过冲短阻尼）；先给交互 Demo 确认手感，再拆两批先后施工验收：① Batch 1 动效批（纯前端独立闭环）→ ② Batch 2 切片挑片闭环（全栈契约+实测）** | 先用交互 Demo 校准曲线与阻尼，避免盲写返工；动效批纯前端见效快、独立验证后存档，再进全栈契约改造风险最低。 |
| **D4** | 跨重启待挑片恢复 | 重启软件后「待人工挑片」状态的恢复方式 | **选 A：原样自动恢复（持久化待挑片上下文到现有 `wb_job.result_json`，零 DB schema 迁移）** | 启动恢复阶段对 `pipeline.run` 且 `result.waiting_review == true` 的父任务豁免 `job_mark_interrupted()` 标失败，并重建 `PipelineCoordinator._pending_reviews` 与活跃 `PipelineRunTracker`；跨天重开软件直接可挑片放行，无需手动找任务续跑。 |
| **D5** | `picked` 作用域边界 | 配置器自动联动、类型不匹配处理、派生高光归属 | **选 1a + 2a + 3a**：<br>① **自动联动与回退**：在模式中新增/移入 `clip.review` 或在其后添加下游切片步骤时，默认将下游步骤 `scope` 设为 `picked`（已手动指定其它值的保持不变）；若删除 `clip.review` 或将步骤移到其前方，原 `picked` 自动回退该模块默认 scope 并提示。<br>② **类型不匹配**：后端严格按能力匹配子集执行（如 `clip.compact` 仅支持 `segment`），0 匹配时该步标 `skipped` 并写明原因且不阻断下游；切片台挑片条按当前勾选实时预览预计执行与预计跳过的步骤。<br>③ **派生高光显式区分**：`scope` 显式区分 `picked`（「跟随挑片（仅已选）」）与 `picked_with_highlights`（「跟随挑片（含派生高光）」），不偷偷混池；暂不引入同模块多次重复 `clip.review`。 | 把原来后端隐式吞并 `scope`、误把长章送入视觉精析、把大章与新高光混成一锅导出的 3 个真实逻辑漏洞一次性理清，所有行为所见即所得。 |
| **D6** | 运行态挑片闭环体验 | 发现入口、切片台挑片条与多集连挑引导 | **1 + 2 + 3 全做**：<br>① 顶栏「切片台」导航项增加克制的待挑片角标，点击直达待挑片项目；<br>② 升级 `PendingReviewBanner` 为完整挑片工作条：展示已勾统计（X 章 + Y 高光）、后续步骤链与预计跳过提示、提供「仅看已勾」筛选开关核对清单；<br>③ 多集批次存在多个待挑片项目时，确认当前项目后自动提示并支持一键切往下一条待挑片项目。 | 消除“暂停后切页面就忘、不知道挑完会跑哪些步骤、多集不知道还有几条没挑”的操作断层。 |
| **D7** | 全站柔和动效覆盖面 | 纳入 Batch 1 的动效分组与零动画禁区 | **4 组全纳 + 明确禁区**：<br>① **物理微弹重排（FLIP + 轻阻尼弹簧）**：`ModeConfigDialog` 步骤轨（拖拽实时让位、非法依赖拒绝让位并轻颤回弹、落位阻尼、`↑/↓` 与增删补位）+ `MergePage`（及采集页待合并清单）同步升级同款可拖拽与微弹让位；<br>② **抽屉与折叠平滑开合**：右侧全局工具抽屉 `GlobalPanelHost` 柔滑进出；`PipelineCard` 步骤列表、模式右栏高级参数、`ClipFold` 平滑高度开合；<br>③ **选中指示与切换跟随**：顶栏阶段导航与页内分段 Tab 微弹滑块跟随；列表选中切换与步骤检查器柔和过渡；<br>④ **浮层与按压微反馈**：Dialog / Popover / Select / ContextMenu / Toast 统一升级微弹曲线，按钮轻按压反馈。<br>**零动画禁区**：视频播放、波形时间轴拖动/缩放、字幕实时编辑、高频帧步进；「减弱动效」开关开启时全站降级即时切换。同步更新 `DESIGN.md` 第 4.8 / 5 节变更记录。 | 纯零依赖方案（Pointer Events + FLIP + CSS `linear()` 弹簧 + `grid-template-rows`），零第三方包体积膨胀，完整兼容 Electron 45 Chromium 与三皮肤/减弱动效契约。 |
| **D8** | 动效手感设置化 | 3 档弹簧曲线进设置页与默认值 | **设置页「外观」新增「动效手感」3 档下拉**：`crisp`（超克制 210ms）/ `balanced`（推荐微弹 260ms，**默认**）/ `bouncy`（稍柔 Q 弹 330ms），与「减弱动效」并列；同时把 `reducedMotion` 与 `motionPreset` 统一收口到 `desktop-prefs.ts`，开机首帧即同步 `data-motion-preset`、`data-motion` 与 `data-reduce-motion`（顺手修复既有 `SettingsPage` 写 `data-motion="reduced"` 而 `motion.css` 监听 `data-reduce-motion="true"` 的脱节缺陷）。 | Demo 确认 3 档均有价值、260ms 最适合作为默认；将开关收口到 `desktop-prefs.ts` 既保证重启即生效，又修复了既有减弱动效在 CSS 层失效的隐患。 |

---

## 二、硬边界（两批施工不可逾越）

1. **零数据库 schema 迁移**：严禁修改 `video_workbench/infra/db.py`；D4 的跨重启恢复全部复用现有 `wb_job.payload_json` / `result_json`。
2. **零新增重型前端依赖**：Batch 1 动效与拖拽全部基于原生 Pointer Events + FLIP + CSS `linear()` / tokens 实现，不引入外部动画或拖拽库，确保离线打包与包体零膨胀。
3. **老配置 100% 兼容**：既有 8 套内置模式、用户已存 `workbench.json` 中的自定义模式、无 `clip.review` 的传统模式均保持原行为不破坏；`clip.chapters.text` 若排在 `clip.review` 后亦支持显式 `scope`（`picked` / `all`）。
4. **视觉与仓库铁律**：严守 `DESIGN.md`（纯 `tokens.css` 语义变量零硬编码色、三皮肤 `studio / ark / exhibition` 全覆盖、双语 `zh-CN` + `en-US` 零裸中文、最小 12px）与 `AGENTS.md`（不碰 `bili_scribe/**` 与 6 份字节锁 txt；单机仅 1 个 `pytest` 进程；UI 截图落 `tmp_path`）。
5. **真实业务闭环验收**：Batch 1 验收前先通过交互 Demo 确认手感，落地后真机/Electron 实测拖拽让位、依赖拦截回弹、抽屉折叠与减弱动效；Batch 2 必跑「配置模式 → 跑至 `clip.review` 暂停 → 重启恢复验证 → 切片台挑片/改边界 → 确认续跑 → 核验下游仅作用于所挑片段并落盘」端到端闭环。

---

## 三、下一步

1. 审阅交互 Demo（`sublate-motion-demo.html`），确认具体弹簧手感档位与交互细节。
2. Demo 拍板后，按序产出并执行：
   - **Batch 1**：Q 弹拖拽 + 全站柔和动效体系（纯前端独立闭环 + 实测确认后 Git 存档）
   - **Batch 2**：切片人工挑片前后端闭环（契约/后端重启恢复/配置器显式 `picked` / 切片台工作条 + 端到端闭环实测确认后 Git 存档）
