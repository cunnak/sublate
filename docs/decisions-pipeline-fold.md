# 任务中心自动化任务折叠栏 · 决策记录

> 状态：已全部确认（D0–D9）。
> 拷打强度：4 档（深挖：主动寻找风险、遗漏和边界情况）。记录方式：结论 + 理由。
> 目标版本：`0.4.0 → 0.4.1`（现读 `video_workbench/__init__.py` 中 `__version__ = "0.4.0"`）。
> 对应执行任务书：`docs/plan-pipeline-fold.md`（交多子代理智能体团队按阶段执行）。

## 已确认决策（D0–D9）

| 编号 | 议题 | 选择 | 结论与理由 |
|---|---|---|---|
| D0 | 拷打强度、文档落盘与执行模式 | 4 档（深挖）+ 落盘 `decisions` 与 `plan` + 9A（多子代理团队执行） | 本需求涉及后端流水线父子建模、同步/跳过/待合并步骤状态机、整条取消与断点续跑，以及前端不闪烁就地更新边界，需深挖后输出无前序上下文可直接派工的执行任务书。 |
| D1 | 「全部」视图去重与分类 Chip 策略 | A（「全部」仅显示父卡去重 + 单项 Chip 仍平铺 + 不新增 Chip） | 在「全部」视图中，由自动化处理模式派发的子任务收进其所属父卡片的折叠栏，不在「全部」顶层重复平铺；切到 `下载 / 转录 / 字幕 / 总结 / 切片 / 导出 / 合并 / 系统` 8 个单项分类 Chip 时，仍平铺展示真实子任务，保留按业务环节查明细的能力；不新增第 10 个 Chip；手动单步发起的任务及改造前无父关联的历史任务在「全部」里照常平铺。 |
| D2 | 多集 / 多视频父卡片粒度 | A（一次提交 = 1 张自动化父卡片） | 单次新建/导入/合并触发一条处理模式只建 1 张自动化父卡片。单视频时折叠栏直接展平步骤清单；多视频时折叠栏内按阶段/视频轻分组展示，使批次共用步骤（`download.batch`、`merge.run`、`summary.collection`）与各集步骤归属完整、不割裂。 |
| D3 | 父任务落盘与数据自包含模型 | A（复用 `wb_job` 新增 `pipeline.run`，零 `db.py` 迁移） | 复用现有 `wb_job` 表新增 `type = "pipeline.run"`，不修改 `video_workbench/infra/db.py` 表结构；将步骤定义、子任务 `job_id` 清单（`child_job_ids`）、同步步骤状态、跳过/失败原因与各步最新进度快照自包含存入父任务的 `payload_json` / `result_json`。好处：重启软件后历史折叠栏不散架；即使旧流水线的子任务被挤出 `job.list` 的 100 条窗口，父卡仍能完整渲染所有子步；进程异常退出可由现有 `repo.job_mark_interrupted` 自动标中断。 |
| D4 | 折叠栏交互深度与纯批量下载范围 | L2（查看 + 关键操作）+ D1（不含纯批量下载） | **L2 交互**：展开可看每步名称、状态标签、独立进度条/百分比、阶段文案或失败原因；父卡支持「取消整条流水线」与「从失败处续跑」；子步骤支持单步「取消」/「重试单步」；到达 `waiting_merge` 时提供「去确认合并」按钮（关弹窗并跳至新建任务页定位待合并清单）。<br>**D1 范围**：仅在自动化处理模式 `steps` 非空时创建 `pipeline.run`；`仅下载 / 导入`（`download_only`，`steps: []`）不建 `pipeline.run`，纯批量下载（`download.batch` + `download.item`）本次不顺带折叠，保持范围聚焦。 |
| D5 | 「取消」与「重试」语义闭环 | 5A（父卡整条取消 / 从失败处续跑 + 子步单步重试不自动续跑） | 1. **父卡「取消」**：置整条流水线取消标记，取消所有在跑/排队的子任务，清理关联内存 `_pending` 待合并项，未开始步骤标 `canceled`，父卡终态落 `canceled`。<br>2. **折叠栏子步「重试单步」**：调用 `job.retry` 仅重跑该子任务，保留 `payload.pipeline_id` 并把新 `job_id` 挂回对应步骤槽实时同步该步进度（交互文案写明「仅重跑该单步，不自动续跑后续步骤」）。<br>3. **父卡「从失败处续跑」**：调用 `job.retry(pipeline_id)` 路由至 `PipelineCoordinator.resume_pipeline()`，保留原失败父卡记录不变，新建一条 `pipeline.run`（`attempts + 1`、`payload.resumed_from`），继承已成功步骤状态，仅重跑失败、取消、因前置失败被阻断跳过及未执行的步骤；已全部成功的父卡不展示重试按钮。 |
| D6 | 总进度算法、部分完成态与等待合并态 | 6A（等权连续）+ P1（部分完成区分）+ W1（`waiting_merge` 活跃态 + 重启标中断） | 1. **总进度（6A）**：按原子步骤槽等权求平均（`succeeded` / `skipped` 记 `1.0`，`running` 取子任务真实 `progress` 0–1，`pending` / `queued` / `waiting_merge` 记 `0.0`，`failed` / `canceled` 保留已达进度或按终态贡献），全成功收尾强制置 `1.0`。<br>2. **部分完成（P1）**：流水线内存在失败步且同时存在成功步（例如 `subtitle.optimize` 失败但降级跑完下游，或多集里部分集成功）时，数据库 `status` 仍落 `"failed"`、`error_code = "PIPELINE_PARTIAL"`，并在 `result.partial_ok = true` 标明；前端据此渲染 `.pill--warn`「部分完成」徽章与清晰摘要（如 `已完成 4/5 步，1 步失败`），全灭则渲染 `.pill--ember`「失败」。<br>3. **等待合并与重启边界（W1）**：流水线暂停于 `merge.run` 等待人工确认时，父卡 `status` 保持 `"running"`，且 `result.waiting_merge = true`、`result.pending_merge_id = "<pm_id>"`，前端显示 `.pill--warn`「待确认合并」徽章；软件退出重启不另做 `_pending` 磁盘持久化，直接由 `repo.job_mark_interrupted` 标中断，重开后可点「从失败处续跑」。 |
| D7 | 底栏状态条与「全部」Chip 角标防双算 | 7A-2（底栏严守 8 类文案）+ C1（「全部」角标 = 顶层可见卡片数） | 1. **底栏（7A-2）**：`WB._jobBucket` 对 `pipeline.run` 返回 `null`，底栏 `#status-jobs-text` 严守既有 8 大业务类与「无进行中任务」文案，继续只统计底层真实在跑/排队子任务，杜绝父+子双算或新增词条破坏既有测试。<br>2. **「全部」角标（C1）**：「全部」Chip 角标等于「全部」视图中实际渲染的顶层卡片数（1 张自动化父卡片算 1，折叠的子任务不重复计数），保证角标数字与界面可见卡片数 1:1 对齐；8 个单项分类 Chip 角标仍按各分类平铺的子任务数计数。 |
| D8 | 默认展开策略与多集内部排版 | 8A（默认收起 + 摘要副行 + 展开记忆）+ M1（按阶段/视频轻分组） | 1. **默认收起（8A）**：任务中心打开时父卡片默认全部收起，副行实时摘要当前推进（如 `第 2/5 步 · 语音转录 64%` / `待确认合并 · 点击展开处理`）；弹窗内以 `expandedPipelines` 记忆用户展开状态，任何 `job.updated` 或 3 秒对账均不得折叠已展开卡片或重建 `.card` 节点。<br>2. **多集轻分组（M1）**：单视频折叠栏直接展平步骤行；多视频（≥2 集）按「共享前置（下载）→ 每集轻分组块 → 手动合并 / 成片步骤 → 共享收尾（合集总览）」轻分组，遵循 `DESIGN.md` 扁平原则，只用 `var(--panel-2)` 与 `var(--line-s)` 划分层次，折叠栏内严禁使用 `.card`。 |
| D9 | 智能体团队协作模式与写权限划分 | 9A（`lead` 主控 + 4 专职子代理，Disjoint Write Scope） | `lead` 统筹阶段推进、审查验收与 Git 存档发版；`backend-pipeline-implementer`、`frontend-jobs-implementer`、`parity-test-implementer` 持有严格互不重叠的文件可写权；`spec-and-quality-reviewer` 保持纯只读负责每阶段「规格合规 + 代码质量/de-slop」双阶段独立审查。 |

## 工程红线与开工前前置约束

1. **零数据库 schema 迁移**：严禁修改 `video_workbench/infra/db.py`；父子关系、步骤快照与恢复元数据全部存入 `wb_job.payload_json` / `wb_job.result_json`。
2. **先建父卡再派子任务（杜绝列表闪现）**：`service.py` 中 `download_start`、`import_local`、`task_mode_confirm_merge` 在触发自动化模式时，必须先创建并落库 `pipeline.run`（发 `job.created`），再在 `JobManager.bind_pipeline(pipeline_id)` 上下文中提交首个子任务（并由 `batch_worker.py` 透传 `pipeline_id` 至子 `download.item`），避免子任务先到前端导致「全部」列表短暂闪现裸子卡。
3. **不阻塞关闭路径**：`pipeline.run` 由 `PipelineCoordinator` 驱动落库与事件推送，不占用 `JobManager` worker 线程或信号量，防止 `waiting_merge` 期间卡住 `JobManager.shutdown()`；`WorkbenchService.close()` 中调用 `self.pipelines.shutdown()` 置取消信号并清理状态。
4. **守住既有测试与视觉铁律**：不破坏 `tests/wb/test_web_tristate.py` 的 `"还没有任务"` / `"var sameSet"` 静态扫描、不破坏 `tests/wb/frontend_test.js` 的 `.modal__body .card` 首行节点引用稳定（折叠栏禁 `.card`）、不破坏 `scripts/check_colors.py` 零硬编码色与 `DESIGN.md` 双皮肤（`ark`/`exhibition`）及 `de-slop` 规范。
5. **阶段 0 脏工作区前置闸门**：调研期间实测 `repo/` 下存在 18 张 `docs/screenshots/**` 已修改未提交文件；实施阶段 0 开工前，`lead` 必须先确认工作区归属并由用户决定存档或清理，未处理干净前严禁派发任何实现子代理。

---

## 阶段 0 拍板记录（D10–D12，2026-11-29 用户确认）

> 出处：阶段 0 只读基线核查报告 + 用户当轮拍板。以下三条是**阶段 1 起跑前置条件**，已按用户口径落盘。

| 编号 | 议题 | 选择 | 结论与理由 |
|---|---|---|---|
| D10 | 阶段 0 实测的 18 张 `docs/screenshots/**` 脏截图如何处置 | 还原，不入库 | 执行 `git checkout -- docs/screenshots/` 还原。实测这 18 张的 mtime 全落在 `2026-11-29 00:27:15 – 00:29:14` 两分钟内，是一次 `scripts/shoot_wb.py` 批量重跑留下的历史归档图，与本功能无关；折叠栏会改任务中心整页布局（其中 6 张正是任务中心相关页），等功能落地后由阶段 3 统一重拍，避免同一页两笔提交各留一版图。**现读还原后 `git status --porcelain` 只剩两行 `?? docs/decisions-pipeline-fold.md` / `?? docs/plan-pipeline-fold.md`。** |
| D11 | 解释器与命令工作目录（承接 `docs/decisions-task-list.md` D9 口径） | 固定外部 venv + 一律在 `repo/` 下执行 | 全部 Python / ruff 命令固定用 `C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe` 与同目录 `ruff.exe`；所有命令在 `repo/` 工作目录下执行，保证 import 的是 `repo/video_workbench`。**不新建 `repo/.venv`。** 实测该 venv 为 Python 3.14.0，`webview / playwright / websockets / yt_dlp / faster_whisper / ctranslate2 / pytest / yaml / requests / pydantic / numpy / PIL` 全部可 import（`httpx`、`jsonschema` 不可 import，本轮无用例依赖）。⇒ 阶段 0 报告里「`.venv` 缺失、全量套件 8 例收集失败、22 条真浏览器用例 skip」那一整组环境债，改用本 venv 后**不再成立**，一律以本 venv 的读数为准。 |
| D12 | `resume_pipeline` 遇到已删项目 / 源文件时的语义 | 单项目或全部失效 ⇒ 抛 `NOT_FOUND` 拦截，不建新流水线；多集仅部分失效 ⇒ 失效项目步骤标 `skipped`（原因「项目或源视频已删除」）并续跑其余有效项目 | 补全 D5「从失败处续跑」未覆盖的一支。**全部失效时一个都不跑**：源没了还建新 `pipeline.run` 只会制造一串 `skipped`，让用户误读成「干了一半」，前置拦截更诚实；**部分失效时只跳过失效项目**：多集场景删掉一集不该阻断其余集。⇒ 实现落在 `PipelineCoordinator.resume_pipeline()` 的源校验分支，测试必须同时钉住两半（全失效抛 `NOT_FOUND` 且**不建新流水线**；部分失效跳过失效项目且其余有效项目真跑）。 |

### 阶段 0 基线（用 D11 的 venv 现读复跑）

- `pytest tests/wb/test_task_modes.py tests/wb/test_jobs.py tests/wb/test_web_tristate.py -q` → **`84 passed in 17.31s`**，`EXIT=0`。
- `ruff check` 与 `ruff format --check` 对阶段 1 的 7 个独占可写文件 → **`All checks passed!`** 与 **`7 files already formatted`**，两个 `EXIT=0`。这三面就是本次改动的起跑线。
