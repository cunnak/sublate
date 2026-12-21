# 处理模式 v2（全高频功能覆盖、工作流编排与全站复用）· 决策记录

> 状态：**已全部确认封板（D0–D9）**
> 拷打强度：4 档（深挖：主动寻找风险、遗漏和边界情况，三轮对齐）
> 记录方式：结论 + 理由
> 日期：2026-12-21
> 配套施工方案：[plan-task-modes-v2.md](./plan-task-modes-v2.md)
> 关联既有决策：[decisions-newtask-modes.md](./decisions-newtask-modes.md)、[decisions-pipeline-fold.md](./decisions-pipeline-fold.md)、[decisions-clip-longform-bc.md](./decisions-clip-longform-bc.md)、[decisions-sublate-ux-clip-v2.md](./decisions-sublate-ux-clip-v2.md)、[decisions-subtitle-ai-v2.md](./decisions-subtitle-ai-v2.md)

---

## 一、已确认决策（D0–D9）

| 编号 | 领域 | 议题 | 结论 | 理由 |
|---|---|---|---|---|
| **D0** | 协作节奏 | 拷打强度与决策记录方式 | **4 档（深挖）+ 落盘决策记录（`docs/decisions-task-modes-v2.md`）** | 本次改造横跨模块目录、依赖图、参数配置、切片人工审查节点、素材库复用入口与老配置兼容，需深挖风险与边界并留可追溯决策记录，再产出施工方案。 |
| **D1** | 定位与入口范围 | 处理模式的生效范围 | **选 B：升级为全站可复用工作流预设（采集页 + 素材库已有项目一键套跑）** | 采集时并不总能确定最终产出形态；素材库对已有单/多个项目一键套用处理模式属于极高频刚需，且后端 `PipelineCoordinator.start_for_projects` 底层天然支持从既有 `project_id` 接续编排。 |
| **D2** | 切片自动化边界 | 切片下游进入流水线的控制方式 | **选 C：全开放 + 支持在切片分析后设「可选手动确认节点」** | 既支持挂机全自动直出（不放确认节点），又支持长录播场景先 AI 分章/分析，暂停到切片台人工勾选/调整后再一键续跑后续去水、文案、批量导出或交付剪映，兼顾效率与人工把关。 |
| **D3** | 模块池目录与粒度 | 完整模块池范围与切片上游拆分粒度 | **选 A：22 个可组合模块（4 分组），将 `clip.compact` / `clip.highlights` / `clip.refine` 独立成可拼装模块；排除 `publish.publish` 与 `clip.topic.compile`** | 与 D2 人工挑片节点协同，支持「AI 仅分章 → 人工挑片 → 仅对勾中大章去水/高光/精析/文案/导出/交付」省 70%+ LLM token 与耗时；排除真实对外发布防误发，排除强自由文本输入的主题聚合。 |
| **D4** | 切片人工确认机制 | 节点形态、多集语义与重启恢复边界 | **选 1A + 2A + 3A：① 独立显式模块 `clip.review`；② 多集按项目各自独立挂起、逐集放行；③ 沿用 `decisions-pipeline-fold` D6-W1 轻量内存挂起 + 重启标中断可续跑（零 DB 迁移）** | 与 `merge.run` 共享同一套「人工确认门禁」心智模型，可插在分章后或导出前任意位置；多集互不阻塞；不增表不迁移，重启靠续跑跳过已完成步原地回到待挑片态。 |
| **D5** | 依赖图解绑 | `clip.analyze` 与 `summary.run` 依赖关系 | **选 A：解绑硬依赖（`clip.analyze` 仅硬依赖 `transcribe`），`summary.run` 降为软参考（有则注入，无则独立分章），100% 兼容老模式** | 对齐 `decisions-clip-longform-bc.md` #5，解除纯剪辑流必须先跑内容总结的阻塞，同时老自定义模式含 `summary.run → clip.analyze` 时仍自动注入总结大纲。 |
| **D6** | 素材库复用与幂等 | 已有项目套用模式的跳过/防覆写与含 `merge.run` 行为 | **选 1A + 2A：① 默认智能跳过已有前置产物（代理/字幕/总结/候选）保护人工成果，导出与交付动作默认执行，弹窗提供「强制重跑已有步骤」勾选项；② 模式含 `merge.run` 时，素材库选 ≥2 项目自动预填待合并清单，仅选 1 个则明确拦截提示** | 避免套用模式误覆盖已精修字幕或已手调切片，同时支持对已有章节树直接套跑下游导出/交付，并打通素材库多选合并全套处理。 |
| **D7** | 参数分层与编排器 UI | 22 模块的分组展示与参数粒度收敛 | **三层收敛：① 可添加模块池按 4 分组展示；② 步骤卡右侧行内最多保留 1–2 个核心形态参数，其余收进默认折叠的「高级参数 ▸」抽屉；③ 全部参数默认「跟随全局设置」，避免与设置页打架。同步补齐两处联动护栏：`clip.export` 选 `9:16 + 主体跟随` 时自动联动/提示补 `clip.focus`；`clip.chapters.text` 落盘写出 `chapters.txt` 到输出目录** | 防止编排器在 `1100×720` 下撑爆或退化成第二个设置页，同时完整覆盖样式、反思精译、横竖屏主体跟踪、HUD、NLE 交付等高频场景差异，并消除空转/静默降级。 |
| **D8** | 切片作用域与容错 | 候选集合传递规则与批量单条失败策略 | **选 1A + 2A：① 经 `clip.review` 后，用户勾选的 `selected_candidate_ids` 向全切片下游透传，`clip.highlights` 产出挂在已选大章下的新高光自动并入下游含高光目标的作用域；② 批量对多条候选跑 `clip.compact / highlights / refine / copy / cover / export` 时单条隔离容错，部分成功落 `partial_ok` 不阻断下游（仅 0 条成功时阻断）** | 避免「先挑大章 → 抽高光 → 导出高光」断链，也防止网关偶发单条超时作废整批挂机成果。 |
| **D9** | 内置预设与实施节奏 | 开箱预设清单与施工方式 | **① 保留既有 5 个内置模式 ID 100% 兼容，新增 3 套高频开箱预设（共 8 套：`longform_to_nle`、`bilingual_hardsub`、`knowledge_obsidian`）；用户个人「录播」套路留作自定义不占内置位；② 先输出 4 批施工计划书 `docs/plan-task-modes-v2.md`，供新 AGY 会话统筹指挥并交外部施工（Gemini 网页端）分批实施与独立验收** | 兼顾老配置零破坏、新高频链路开箱即用与四批纵向可控交付，每批结束可独立验证与 Git 存档。 |

---

## 二、硬边界（施工期不可逾越）

1. **零数据库 schema 迁移**：严禁修改 `video_workbench/infra/db.py`。自定义模式继续存 `WorkbenchConfig.app.task_modes`（落盘 `workbench.json`，绝不污染共享 `config.yaml`）；流水线父任务与 `clip.review` 快照继续复用 `wb_job` 的 `pipeline.run`（`payload_json` / `result_json`）。
2. **RPC 基线同步**：本方案预计新增 4 条 RPC（`task_mode.run_projects`、`task_mode.pending_reviews`、`task_mode.confirm_review`、`task_mode.cancel_review`），必须在同一笔改动中同步追加至 `tests/wb/rpc_baseline.txt`（165 → 169）与 `desktop/shared/ipc-contract.ts`。
3. **老数据与旧前端兼容**：既有 5 个内置 ID、既有自定义 `task_modes` JSON、旧 `video_workbench/web/js/pages/newtask.js`（遇新参数 `kind` 优雅降级不报错）均须保持兼容；`desktop/e2e/parity-b1/unit-checks.mjs` 检查的所有导出 TS 接口名不可删除。
4. **视觉与仓库铁律**：严守 `DESIGN.md`（纯 `tokens.css` 语义变量零硬编码色、三套皮肤 `studio / ark / exhibition` 全覆盖、最小 12px、零原生 `<select>`、全量双语 `zh-CN` + `en-US` 零裸中文、无常驻教学灰字）；严守 `AGENTS.md`（不碰 `bili_scribe/**` 与 6 份字节锁 `resources/prompts/*.txt`；单机同时仅 1 个 `pytest` 进程；UI 截图一律落 `tmp_path`）。
5. **真实业务闭环验收**：每批禁止仅凭 typecheck/编译/截图交差，必须验证「前端操作触发 → 真实后端状态/任务变更 → 产物落盘与界面回显」闭环，获用户确认后再带显式 `-- <pathspec>` 提交 Git。
