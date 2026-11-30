# 任务中心自动化任务折叠栏 · 多智能体团队执行任务书

> 版本：v1.0（2026-11-29 · 智能体团队协作版）
> 执行者：由主控代理 `lead` 统筹，按 `subagent-driven-development` 模式分派给 4 个专职子代理执行（无前序对话上下文亦可直接照本文逐阶段派工）
> 权威决策依据：`docs/decisions-pipeline-fold.md`（D0–D9，已全部确认）
> 仓库作业规则：`AGENTS.md`（Python 解释器口径见下方「执行环境口径」、代码位置引用一律用符号名不写行号、大文件仅局部 `edit`、`%TEMP%` 牙齿隔离）
>
> **执行环境口径（D11，2026-11-29 用户拍板）**：`repo/` 下**没有** `.venv`（AGENTS.md 文档口径与实际不符，已登记为环境债）。全部 Python 与 ruff 命令固定使用
> `C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe` 与同目录 `ruff.exe`，**工作目录一律 `repo/`**（保证 import 的是 `repo/video_workbench`）。本文件下文所有命令已按此口径写死；执行前先 `$env:PYTHONIOENCODING="utf-8"` 与 `$env:PATH="C:\Program Files\Git\cmd;$env:PATH"`。
> 界面规范依据：`DESIGN.md`（纯 `tokens.css` 变量、双皮肤 `ark` / `exhibition`、最小字号 12px、单层扁平、零 emoji / 零新增手绘 SVG、`de-slop` 清单）

---

## 一、目标、架构与改动边界

### 1.1 背景与要解决的 4 个根因痛点
1. **缺少自动化父任务实体**：现行 `PipelineCoordinator`（`video_workbench/core/task_modes.py`）仅在后台线程依次触发子任务，既不入 `wb_job`，其发出的 `task_mode.progress` 在前端也没有消费者；任务中心「全部」视图里只能看到散落的单个子任务卡片，难以一眼把握一条自动化流水线的全貌。
2. **非 `wb_job` 步骤完全不可见**：`publish.note`（生成发布草稿）与 `video.export`（`export_mode == "subtitles_only"`）同步执行不进 `wb_job`，前置失败触发的 `skipped` 步骤以及 `merge.run` 暂停态 `waiting_merge` 也没有任务记录，用户无法知道某一步是否已跳过、已完成或正卡在等待手动合并。
3. **缺少整条取消与断点续跑闭环**：用户在「全部」视图需要直接取消整条自动化流水线（含排队中的子任务与关联待合并项），或在部分步骤失败后从失败处续跑，而非手动一个个重跑。
4. **100 条截断下的父子分离风险**：任务列表默认只取最近 100 条 `wb_job`；若只靠前端按 `job.list` 临时拼装父子关系，多集流水线或较早流水线的子任务被挤出前 100 条后折叠栏就会缺行。因此父任务必须自带**自包含步骤快照**落盘。

### 1.2 改动范围围栏（Scope Fence）与文件独占写权映射

**允许改动清单（每个文件有且仅有 1 个写入所有者，严禁跨界写）**：

| 文件 | 动作 | 唯一写入所有者（Owner） | 核心职责 |
|---|---|---|---|
| `video_workbench/infra/repo.py` | 修改 | `backend-pipeline-implementer` | `_job_target_title` 补充 `pipeline.run` 标题生成规则 |
| `video_workbench/app/jobs.py` | 修改 | `backend-pipeline-implementer` | 新增 `JobManager.bind_pipeline(pipeline_id)` 线程局部上下文注入；`JobManager.retry` 保留 `payload.pipeline_id` |
| `video_workbench/workers/batch_worker.py` | 修改 | `backend-pipeline-implementer` | `make_batch_handler` 将父 `download.batch` 的 `payload.get("pipeline_id")` 透传至子 `download.item` |
| `video_workbench/core/task_modes.py` | 修改 | `backend-pipeline-implementer` | `PipelineCoordinator` 统一创建/驱动 `pipeline.run` 父任务、实时步骤快照与等权进度、整条取消 `cancel_pipeline`、断点续跑 `resume_pipeline`、单步重试回挂 `attach_retried_child` 与 `shutdown` |
| `video_workbench/app/service.py` | 修改 | `backend-pipeline-implementer` | `download_start` / `import_local` / `task_mode_confirm_merge` 先建父任务再派子任务（`steps` 非空时）；`job_cancel` / `job_retry` 对 `pipeline.run` 路由；普通子任务 `job_retry` 触发回挂；`close()` 调 `self.pipelines.shutdown()` |
| `tests/wb/test_task_modes.py` | 修改 | `backend-pipeline-implementer` | 覆盖单集/多集快照、同步/跳过/等待合并态、等权连续进度、`PARTIAL` 与全败区分、整条取消、断点续跑、单步重试回挂与不阻塞关闭 |
| `tests/wb/test_jobs.py` | 修改 | `backend-pipeline-implementer` | 覆盖 `pipeline.run` 的 `target_title`、`bind_pipeline` 注入、`batch_worker` 透传 `pipeline_id` 及 `job_cancel` / `job_retry` 路由 |
| `video_workbench/web/js/app.js` | 修改 | `frontend-jobs-implementer` | 「全部」视图折叠去重与 `C1` 角标；折叠栏展开记忆与就地更新；同步/待合并/部分完成状态徽章；父/子 L2 操作按钮；防双算（`_jobBucket` 对 `pipeline.run` 返 `null`） |
| `video_workbench/web/js/pages/newtask.js` | 修改 | `frontend-jobs-implementer` | 接收 `focusPending` 参数，切页挂载后自动滚动定位并高亮对应待合并卡片 |
| `video_workbench/web/js/mock.js` | 修改 | `frontend-jobs-implementer` | 补充 `pipeline.run` 演示数据（进行中、多集部分完成、待确认合并）及对应 `job.cancel` / `job.retry` mock 行为（保持既有测试夹具兼容） |
| `video_workbench/web/css/app.css` | 修改 | `frontend-jobs-implementer` | `.jobs-pipe__*` 折叠开关、步骤行、进度条、多集轻分组与状态样式（100% 使用 `tokens.css` 变量，零硬编码色） |
| `tests/wb/frontend_test.js` | 修改 | `parity-test-implementer` | 同步「全部」折叠去重、`C1` 角标、底栏防双算、展开记忆与不换节点就地更新、多集轻分组、待合并跳转与 L2 按钮契约测试 |
| `scripts/shoot_wb.py` | 修改 | `parity-test-implementer` | 增加任务中心折叠栏截图（默认收起态 + 单集展开态 + 多集分组/待合并态 × `1440×900` / `1100×720` × `ark` / `exhibition`） |
| `video_workbench/__init__.py` | 阶段 4 抬版本 | `lead` | 仅在阶段 3 获用户确认后，将 `__version__` 从 `0.4.0` 抬至 `0.4.1` |

**严禁改动清单（Hard Non-Goals）**：
- `video_workbench/infra/db.py`（零 schema 迁移，绝不修改 `wb_job` 表结构）。
- `video_workbench/web/css/tokens.css`（不新增颜色变量）。
- `bili_scribe/` 与全部字节锁定路径（`resources/prompts/*.txt`、`video_workbench/core/summary/roles.py`、`video_workbench/core/summary/summarizer.py`、`video_workbench/infra/notecache.py`）。

### 1.3 必须守住的既有契约与测试哨兵
1. **`tests/wb/test_web_tristate.py` 静态扫描契约**：
   - `test_jobs_empty_state_offers_the_action_instead_of_pointing_at_it`：剥除 `app.js` 注释后查找 `"还没有任务"`，并断言其后 700 字符窗口内包含 `"跑一个演示任务"` 和 `"onclick"`，且全文件代码不含 `"右下角"`。
   - `test_an_empty_job_list_is_not_treated_as_unchanged`：在 `app.js` 查找 `"var sameSet"`，并断言其后 420 字符窗口内包含 `"jobs.length > 0"` 或 `"showingEmpty"`。
2. **`tests/wb/frontend_test.js` DOM 与底栏契约**：
   - 任务中心 `.modal__body .card` 必须**严格只代表顶层任务卡**；折叠栏容器、分组块、步骤行**严禁使用 `.card` 类名**。
   - `syncJobEvent` 与 `applyJobs` 的 `sameSet === true` 分支必须**就地更新现有 DOM 引用**（`after === row` 同一节点引用），绝不能清空重建列表或折叠用户已展开的抽屉。
   - `WB._jobBucket` 与 `WB._countJobs` 必须继续严守 8 大分类（`download / transcribe / subtitle / summary / clip / export / merge / system`）既有断言；`error_message` 展示断言保持绿灯。
3. **颜色与视觉契约（`scripts/check_colors.py` + `DESIGN.md`）**：
   - `app.css` 禁止出现 `#RRGGBB` / `rgb()` / `rgba()`；只用 `tokens.css` 语义变量（如 `--panel-2`、`--line`、`--line-s`、`--text`、`--muted`、`--acid`、`--ember`）。
   - 折叠栏最小字号 `12px`，扁平无渐变/无投影/无多层卡片嵌套，正文中零 emoji、零新增手绘 SVG。

### 1.4 TDD Route
- `mode`: `auto` → `decision`: `light`
- 依据：不改 DB schema 与并发信号量底座；后端状态机、快照一致性、取消/续跑由 `tests/wb/test_task_modes.py` 与 `tests/wb/test_jobs.py` 强覆盖；前端折叠去重、展开记忆、就地更新与视觉验收由 `tests/wb/frontend_test.js`、`tests/wb/test_web_tristate.py` 与 `scripts/shoot_wb.py` 双皮肤双尺寸截图共同验证。

---

## 二、智能体团队协作架构与分工规范（D9）

> **硬性执行要求**：主代理 `lead` **必须**使用子代理/团队派发能力将阶段 1–3 的编码、测试与审查工作拆派给下述 4 个专职子代理执行，严禁 `lead` 单线程包办实现与审查。

### 2.1 团队角色编制与职责矩阵

| 角色代号 | 角色定位 | 独占可写文件（Write Scope） | 禁区（Hard Non-Goals） | 停止条件（Stop Condition） |
|---|---|---|---|---|
| **`lead`**（主控） | 统筹协调者 & 唯一 Git/用户接口 Owner | 仅阶段 4 的 `video_workbench/__init__.py` | 阶段 1–3 禁手改业务或测试文件；禁跳过审查或用户确认闸门 | 阶段 0 基线核查 → 派发阶段实现 → 派发只读审查 → 向用户汇报确认 → `-- <paths>` 提交 → 阶段 4 发版 |
| **`backend-pipeline-implementer`** | 后端父子建模与状态机子代理（阶段 1） | `repo.py`、`jobs.py`、`batch_worker.py`、`task_modes.py`、`service.py`、`test_task_modes.py`、`test_jobs.py` | 禁碰 `db.py`、任何 `web/**` 或 `frontend_test.js`；**禁执行任何 Git 写操作** | 完成 §3.1–§3.3；`pytest tests/wb/test_task_modes.py tests/wb/test_jobs.py` 全绿；改动文件 `ruff check` 与 `ruff format --check --diff` 0 报错 |
| **`frontend-jobs-implementer`** | 前端折叠栏与交互子代理（阶段 2） | `app.js`、`newtask.js`、`mock.js`、`app.css` | 禁碰任何 `.py` 文件、`tokens.css` 或 `tests/**`；**禁执行任何 Git 写操作** | 完成 §3.4；3 个 JS 文件 `node -c` 0 错；`check_colors.py` 绿；`pytest tests/wb/test_web_tristate.py` 绿 |
| **`parity-test-implementer`** | 前端契约测试、牙齿与截图子代理（阶段 3） | `tests/wb/frontend_test.js`、`scripts/shoot_wb.py` | **禁改 `video_workbench/**` 任何产品代码**（发现缺陷报 `BLOCKED` 退回 `lead`）；牙齿只在 `%TEMP%` 副本做；**禁 Git 写操作** | 完成 §4.5 新增用例、牙齿验红证据与双皮肤双尺寸截图；`npm run test:wb` 与 `pytest tests/wb -q` 与 `ruff` 全绿 |
| **`spec-and-quality-reviewer`** | 独立规格合规与代码质量审查子代理（阶段 1/2/3 各调一次） | **无（纯只读 Read-Only）** | 禁改任何文件、禁运行写盘命令 | 对当前阶段 `git diff` 与测试回显依次审 ① **Spec Compliance**（对照 D0–D9 与 §3）② **Code Quality & De-Slop**（对照 `AGENTS.md` / `DESIGN.md`）；全过签 `APPROVED`，否则列符号名退回 |

### 2.2 团队协作的五条铁律
1. **Git 写操作收口于 `lead` 一人**：任何实现或审查子代理严禁执行 `git add`、`git commit`、`git reset`、`git checkout`、`git restore`。`lead` 每次提交必须使用 `git commit -m "..." -- <显式文件列表>` 并以 `git log --oneline -1` 现读核验。
2. **上下文包自包含投递**：派发子代理时必须复制第四节对应模板的完整规格、写权列表、禁区和自检命令，不得假设子代理看过历史对话。
3. **双阶段审查闭环**：每个实现阶段回报 `DONE` 后，必经 `spec-and-quality-reviewer` 审查通过（`APPROVED`），再向用户汇报完整实测证据并等待确认，获批后才允许提交并进入下一阶段。
4. **阶段推进顺序**：默认严格串行（阶段 1 → 审查确认并提交 → 阶段 2 → 审查确认并提交 → 阶段 3 → 审查确认并提交 → 阶段 4 发布），确保每笔小功能先确认后存档。
5. **大文件局部编辑与符号名引用**：修改 `service.py`、`repo.py`、`task_modes.py`、`app.js`、`newtask.js`、`mock.js`、`app.css`、`frontend_test.js` 时严禁「read 全文 + write 整写」，只用 `edit` 局部替换并检查 `git diff --numstat`；引用代码位置一律使用函数/方法/变量符号名，禁止依赖易漂移的行号。

---

## 三、后端与前端详细技术规格

### 3.1 `pipeline.run` 数据契约（零 `db.py` schema 迁移，D3）

复用 `wb_job` 表新增任务类型 `type = "pipeline.run"`（`project_id = None` 或首项目 ID 均不强制外键，建议统一置 `None` 并将项目列表放入 `payload.project_ids`，避免单项目删除触发 `ON DELETE CASCADE` 把多集父任务误删）。

#### A. `payload`（存入 `wb_job.payload_json`）
```json
{
  "mode_id": "summary_clips",
  "mode_name": "总结与切片候选",
  "source_kind": "download",
  "title": "线性代数公开课（共 3 集）",
  "collection_title": "线性代数公开课",
  "out_dir": "",
  "steps": [
    { "module": "transcribe", "params": {} },
    { "module": "summary.run", "params": { "role": "" } },
    { "module": "clip.analyze", "params": { "kinds": "all" } }
  ],
  "download_job_id": "job_xxxxxxxx",
  "project_ids": ["pj_1", "pj_2", "pj_3"],
  "resumed_from": ""
}
```
- `source_kind` 取值：`"download"`（B站下载发起）、`"local"`（本地导入发起）、`"merge"`（第一步为手动合并发起）、`"resume"`（断点续跑发起，需带 `resumed_from` 原父任务 ID）。
- 仅当 `steps` 非空时才创建 `pipeline.run`；`download_only`（`steps == []`）不创建 `pipeline.run`（D4-D1）。

#### B. `result`（自包含步骤快照，存入 `wb_job.result_json` 并随 `job.updated` 推送）
```json
{
  "schema_version": 1,
  "mode_id": "summary_clips",
  "mode_name": "总结与切片候选",
  "waiting_merge": false,
  "pending_merge_id": "",
  "partial_ok": false,
  "summary": {
    "total": 4,
    "succeeded": 2,
    "running": 1,
    "queued": 0,
    "waiting_merge": 0,
    "failed": 0,
    "canceled": 0,
    "skipped": 1,
    "pending": 0
  },
  "child_job_ids": ["job_dl_batch", "job_tr_1", "job_sum_1"],
  "groups": [
    {
      "group_key": "shared_download",
      "title": "素材获取",
      "project_id": "",
      "steps": [
        {
          "step_key": "download",
          "module": "download.batch",
          "label": "批量下载",
          "kind": "job",
          "status": "succeeded",
          "progress": 1.0,
          "stage": "完成 2/2",
          "error_message": "",
          "job_id": "job_dl_batch",
          "project_id": "",
          "can_retry": false,
          "can_cancel": false,
          "retried_standalone": false
        }
      ]
    },
    {
      "group_key": "pj_1",
      "title": "01 · 行列式定义",
      "project_id": "pj_1",
      "steps": [
        {
          "step_key": "pj_1:1:transcribe",
          "module": "transcribe",
          "label": "语音转录",
          "kind": "job",
          "status": "running",
          "progress": 0.64,
          "stage": "识别中 64%",
          "error_message": "",
          "job_id": "job_tr_1",
          "project_id": "pj_1",
          "can_retry": false,
          "can_cancel": true,
          "retried_standalone": false
        }
      ]
    }
  ]
}
```
- **步骤 `kind` 取值**：`"job"`（产生真实 `wb_job`）、`"sync"`（如 `publish.note`、仅字幕模式 `video.export`）、`"manual_merge"`（`merge.run` 等待/确认阶段）。
- **步骤 `status` 取值**：`"pending"`（未开始）、`"queued"`（排队中）、`"running"`（进行中）、`"waiting_merge"`（等待人工确认合并）、`"succeeded"`（完成）、`"skipped"`（被跳过，如单集跳过合集总览、无词级跳过断句、前置失败阻断跳过，须在 `stage` 写明原因）、`"failed"`（失败，须填 `error_message`）、`"canceled"`（已取消）。
- **`child_job_ids`**：包含本流水线派生出的所有子任务 ID（含 `download.batch`、其下所有 `download.item`（由前端或后端补充关联）、以及每步创建的子任务与单步重试产生的新 `job_id`），供前端快速去重。

### 3.2 父子关联注入与无闪现创建时序（`jobs.py` + `batch_worker.py` + `service.py`）

1. **`video_workbench/app/jobs.py`（`JobManager`）**：
   - 在 `JobManager` 中增加线程局部上下文管理方法 `bind_pipeline(self, pipeline_id: str)`（`contextlib.contextmanager`，内部用 `threading.local()` 栈保存当前线程的 `pipeline_id`，退出 `with` 块恢复原值）。
   - 在 `JobManager.submit()` 构造 `body` 时：若 `job_type != "pipeline.run"` 且 `"pipeline_id" not in body`，从线程局部读当前绑定的 `pipeline_id`，非空则写入 `body["pipeline_id"] = current_pipeline_id`。**绝不修改任何 `service.*` 既有业务方法签名**。
   - 在 `JobManager.retry()` 中：沿用原任务 `job.get("payload") or {}` 时完整保留其中的 `pipeline_id`（新任务也携带同一 `pipeline_id`），防止单步重试后该任务在「全部」视图里逃逸成第二张孤立卡片。
2. **`video_workbench/workers/batch_worker.py`（`make_batch_handler`）**：
   - 构造 `shared` 字典时，若 `payload.get("pipeline_id")` 非空，透传 `"pipeline_id": str(payload.get("pipeline_id"))` 到 `shared`，从而让每个子 `download.item` 的 `payload` 也携带同一 `pipeline_id`。
3. **`video_workbench/app/service.py`（入口创建时序，杜绝闪现）**：
   - `download_start`：当 `steps` 非空或 `mode_id` 解析出非空步骤（`resolved_steps = self.pipelines.resolve_steps(steps, mode_id)` 且 `len(resolved_steps) > 0`）时：
     1. **先**调用 `self.pipelines.create_download_pipeline(...)` 写入 `pipeline.run`（`status="running"`）并触发 `job.created`；
     2. **再**在 `with self.jobs.bind_pipeline(pipeline_id):` 上下文内提交 `download.batch`（`self.jobs.submit(BATCH_TYPE, ...)`）；
     3. 最后调用 `self.pipelines.attach_download_and_start(pipeline_id, job["id"], ...)` 启动观察线程。
     4. 若 `resolved_steps` 为空（如 `download_only`），**不创建** `pipeline.run`，走既有逻辑（D4-D1）。
   - `import_local`：当解析出的步骤非空且有有效导入项目 `ids` 时，先创建并落库 `pipeline.run`，再启动 `PipelineCoordinator.start_for_projects(..., pipeline_id=...)`。
   - `task_mode_confirm_merge`：若 `pending_id` 对应队列项已绑定 `pipeline_id`，在 `with self.jobs.bind_pipeline(pipeline_id):` 下调 `confirm_merge`；若「合并片段」是模式第 1 步（无既有 `pending_id` 且 `post_steps` 非空），先创建 `pipeline.run`（步骤含 `merge.run` + `post_steps`），再在 `bind_pipeline(pipeline_id)` 下启动 `merge.run` 并挂接 `_finish_merge`。

### 3.3 `PipelineCoordinator` 状态机、进度聚合、取消与续跑（`task_modes.py` + `service.py` + `repo.py`）

1. **生命周期托管与关闭边界**：
   - `pipeline.run` 通过 `self.service.repo.job_create(...)` 建行，由 `PipelineCoordinator` 自己管理状态推进、写 `wb_job` 与通过 `self.service.events.emit` / `emit_now` 推送事件，**不占用 `JobManager._threads` 与信号量**，避免 `waiting_merge` 长期阻塞 `JobManager.shutdown()`。
   - 新增 `PipelineCoordinator.shutdown(self)`：对所有活跃流水线置取消 `threading.Event`、通知后台轮询线程快速退出并清理内存 `_pending`；在 `WorkbenchService.close()` 中于 `self.jobs.shutdown()` 前调用 `self.pipelines.shutdown()`。
2. **步骤槽构建与实时快照同步**：
   - 在 `_watch_download`、`_launch`、`_run_batch`、`_run_pre_then_queue_merge`、`_register_pending`、`_finish_merge`、`confirm_merge`、`_run_project`、`_run_step`、`publish.note`、`_finalize_collection_overview` 全链路中维护统一的 `PipelineRunTracker`（线程安全锁保护）：
     - 单项目：1 个分组（或扁平 `groups: [{ group_key: pid, title, project_id, steps: [...] }]`）。
     - 多项目（`len(project_ids) >= 2`）：
       - 有下载前置时：`shared_download` 分组；
       - 有合并前步骤或无合并时：每个项目各 1 个分组（`pj_i`）；
       - 含 `merge.run` 时：`shared_merge` 分组（含 `merge.run` 槽；合并产生 `merged_id` 后追加成片后续步骤分组 `merged_id`）；
       - 含 `summary.collection` 且 `len(project_ids) >= 2` 时：尾部 `shared_collection` 分组（`summary.collection` 只在该共享分组建 1 个槽，不在每个单集分组重复生成，单集自动跳过并记入快照）。
     - **实时进度拉取与节流推送**：`_wait_job(job_id)` 轮询期间（以及 `_watch_download` 等待下载期间），读取当前子任务的 `progress` / `stage` / `status` 同步回对应步骤槽；计算父任务总进度，仅当步骤状态跃迁或距离上次推送 ≥ `0.5s` 时写库（`repo.job_update`）并 `emit("job.updated", {"id": pid, "status": "running", "stage": summary_stage, "progress": overall, "result": snapshot})`。
3. **等权连续进度算法（D6-6A）与父卡摘要文案**：
   - 遍历 `groups` 内所有原子步骤槽 `slots`（数量 `N >= 1`）：
     - `status in ("succeeded", "skipped")` → 贡献 `1.0`；
     - `status == "running"` → 贡献 `clamp(float(step.progress or 0.0), 0.0, 1.0)`；
     - `status in ("failed", "canceled")` → 贡献 `clamp(float(step.progress or 0.0), 0.0, 1.0)`（已终结不退回 0）；
     - `status in ("pending", "queued", "waiting_merge")` → 贡献 `0.0`。
   - 总进度 `overall = sum(contributions) / N`；进行中上限 `0.99`（除非全部终结且收尾成功置 `1.0`）。
   - 收起态 `stage` 摘要优先级：
     1. `waiting_merge == True` → `"待确认合并 · 点击展开处理"`；
     2. 有 `running` 步 → 例如单视频 `"第 2/5 步 · 语音转录 64%"`、多视频 `"进行中 · 已完成 3/8 步"`；
     3. 收尾完成：全过 → `"已完成 N/N 步"`；部分完成（`partial_ok`）→ `"已完成 X/N 步，Y 步失败"`；全败 → 首个失败原因；已取消 → `"已取消（已完成 X/N 步）"`。
4. **终态判定与部分完成（D6-P1 & D6-W1）**：
   - 所有步骤终结后统计 `summary`：
     - `failed == 0 and canceled == 0` → `status = "succeeded"`, `progress = 1.0`, `error_code = None`, `result.partial_ok = False`；
     - 存在 `canceled > 0` 且由取消触发 → `status = "canceled"`, `error_code = "CANCELED"`；
     - `failed > 0` 且 `succeeded > 0` → `status = "failed"`, `error_code = "PIPELINE_PARTIAL"`, `error_message = f"部分完成：{succeeded}/{total} 步成功，{failed} 步失败"`, `result.partial_ok = True`；
     - `failed > 0` 且 `succeeded == 0` → `status = "failed"`, `error_code = "PIPELINE_FAILED"`, `error_message = first_failed_reason`, `result.partial_ok = False`。
   - 到达 `_register_pending` 时：置 `merge.run` 槽为 `status = "waiting_merge"`、`result.waiting_merge = True`、`result.pending_merge_id = pending["id"]`，父卡保持 `status = "running"` 并立即可见；若软件退出重启，不持久化 `_pending`，由 `repo.job_mark_interrupted()` 标中断。
5. **整条取消 `cancel_pipeline(pipeline_id)`（D5-5A）**：
   - `service.job_cancel(id)` 先读取 `job = self.jobs.get(id)`；若 `job["type"] == "pipeline.run"`，委托给 `self.pipelines.cancel_pipeline(id)`。
   - `cancel_pipeline` 执行：
     - 若父任务已处终态，幂等返回当前记录；
     - 置该 `pipeline_id` 的取消 `Event`；
     - 若关联 `waiting_merge` pending 项存在，从 `_pending` 移除并发送 `task_mode.pending_merges` 更新；
     - 遍历当前已知所有 `child_job_ids`（包含 `download.batch` 及其下活跃 `download.item`），对仍处于 `running` / `queued` 的子任务调用 `self.service.jobs.cancel(cid)`；
     - 将快照中所有 `pending` / `queued` / `running` / `waiting_merge` 步标为 `canceled`，写库终态 `status = "canceled"` 并 `emit_now("job.finished", ...)`。
   - 同时在 `_run_project`、`_run_batch`、`_watch_download`、`_wait_job` 轮询检查点加入 `is_pipeline_canceled(pipeline_id)` 检查，立即中止后续步骤派发。
6. **断点续跑 `resume_pipeline(pipeline_id)`（D5-5A）**：
   - `service.job_retry(id)` 先读取 `job = self.jobs.get(id)`；若 `job["type"] == "pipeline.run"`，委托给 `self.pipelines.resume_pipeline(id)`。
   - `resume_pipeline` 执行：
     - 若原父任务处于 `running` / `queued`，抛 `WBError("CONFLICT", "流水线正在进行中，不能续跑")`；
     - 保留原失败/取消记录不变，新建一条 `pipeline.run`（`attempts = int(old.get("attempts") or 0) + 1`、`payload.resumed_from = old["id"]`），立即发 `job.created`；
     - 核对前置现场并按原阶段顺序只重跑未成功环节：
       - 若原 `download` 步未成功（无可用 `project_ids`）：重新提交受 `bind_pipeline` 保护的 `download.batch`（注意：若原 `download.batch` 为部分失败且有 `failed_items`，优先全量校验后走 `download_start` 同源参数重下缺失集，或在下载已落成项目时直接跳过下载步）；
       - 若已有 `project_ids`：对各项目比对旧快照中每个步骤槽——已 `succeeded`（且对应项目和必需产出如字幕/总结仍存在）保持 `succeeded` 直接继承；其余（`failed`、`canceled`、`skipped`、`pending`、`waiting_merge`）重置为 `pending` 并按依赖顺序执行；
       - 若含 `merge.run` 且该步未成功（含重启中断的 `waiting_merge`）：执行前置未完成步骤后重新进入 `_register_pending` 恢复待确认合并态；若 `merge.run` 已完成且已登记 `merged_id` 项目存在，则直接续跑其后未完成的成片步骤。
     - **源已消失的处置（D12，2026-11-29 用户拍板）**：续跑前必须做一次源校验——
       - **单项目流水线，或全部 `project_ids` 已失效**（项目目录不在、或本地源视频文件已删除）：**直接抛 `WBError("NOT_FOUND", "项目或源视频已删除，无法续跑")`，不建新 `pipeline.run`、不发 `job.created`、不改动原父卡记录**；
       - **多集且仅部分失效**：只把失效项目对应的步骤槽标 `status = "skipped"` 并写明 `error_message = "项目或源视频已删除"`（计入 `summary.skipped`，等权进度按 `skipped` 记 `1.0`），其余有效项目照常续跑；若因此导致「有成功步 + 有失败步」则父卡终态仍走 `PIPELINE_PARTIAL`（D6-P1）。
       - 判定「有效」的口径：项目记录存在且其源视频路径 `os.path.isfile` 为真；`merge.run` 的产物以已登记的 `merged_id` 项目是否存在为准。
7. **单步重试回挂 `attach_retried_child(pipeline_id, old_job_id, new_job)`（D5-5A）**：
   - 在 `service.job_retry(id)` 中对普通子任务完成 `new_job = self.jobs.retry(id)` 后，检查 `pid = str((new_job.get("payload") or {}).get("pipeline_id") or "")`；若存在，调用 `self.pipelines.attach_retried_child(pid, id, new_job)`：
     - 在父 `pipeline.run` 的快照里定位 `job_id == old_job_id` 的步骤槽，更新其 `job_id = new_job["id"]`、`status = new_job["status"]`、`progress = 0.0`、`error_message = ""`、`retried_standalone = True`，将 `new_job["id"]` 加入 `child_job_ids`；
     - 启动轻量 daemon 跟踪线程盯住 `new_job["id"]` 直到终态，把单步新进度与终态实时同步回父快照与 `summary`（**不自动续跑下游步骤**；若最终全部步骤均达 `succeeded` / `skipped`，可将父任务快照 `partial_ok` 清零并按需更新摘要）。
8. **`video_workbench/infra/repo.py`（`_job_target_title`）**：
   - 增加 `if job_type == "pipeline.run":` 分支：取 `mode_name = str(payload.get("mode_name") or "").strip()` 与 `title = str(payload.get("title") or "").strip()`，同时存在返回 `f"{mode_name} · {title}"`，缺其一返回非空那一个。

### 3.4 前端折叠栏、去重、防双算与就地更新规格（`app.js` + `newtask.js` + `mock.js` + `app.css`）

1. **`video_workbench/web/js/app.js`**：
   - **类型标签与底栏防双算**：
     - `JOB_TYPE_LABELS["pipeline.run"] = "自动化"`；
     - `jobBucket(job)` 开头显式处理 `if (kind === "pipeline.run") return null;`（D7-7A-2：确保底栏 `WB._countJobs` 与 `#status-jobs-text` 严格只统计底层 8 类真实子任务，绝对不双算）。
   - **`mergeJob(incoming)` 快照保护**：
     - 当 `incoming` 携带有效 `result` 对象时允许更新 `merged.result`；当 `incoming` 未携带 `result`（例如子任务自己的 `job.updated` 不影响父任务，或极简心跳）时保留旧 `job.result`；已有 `MERGE_KEEP` 保留 `target_title` / `type` / `payload` 等。
   - **「全部」去重与 `C1` 角标统计**：
     - 编写纯函数 `collectFoldedChildIds(allJobs)`（可暴露 `WB._collectFoldedChildIds` 供测试）：遍历 `allJobs` 中所有 `jobKind(j) === "pipeline.run"` 的任务，收集其 `result.child_job_ids` 数组里的 ID，同时收集任意任务其 `payload && payload.pipeline_id` 指向当前 `allJobs` 中存在的某个 `pipeline.run` 的任务 ID，合并成一个 `Set/Map`。
     - **「全部」过滤规则**：当 `activeCategory === "all"` 时，列表展示 `allJobs.filter(function (j) { return !foldedIds[j.id]; })`；当 `activeCategory !== "all"` 时，**不过滤 `foldedIds`**，只按 `jobBucket(j) === activeCategory` 平铺展示真实子任务（D1）。
     - **Chip 角标计数（D7-C1）**：`counts.all` 等于 `allJobs` 减去 `foldedIds` 命中的子任务数（即「全部」视图里顶层实际渲染的卡片数）；其余 8 个单项分类 Chip 角标按 `jobBucket(j)` 正常统计，两者各自与肉眼可见卡片数 1:1 匹配。
   - **折叠状态记忆与父卡片 DOM 结构（严守 `.card` 契约）**：
     - 在 `openJobsModal()` 内维护 `var expandedPipelines = {};`（键为父任务 `job.id`，默认全为 `false` 即收起，D8-8A）。
     - 顶层 `jobRow(job, repaint)` 保留 `.card[data-job-id]`；若 `jobKind(job) === "pipeline.run"`，在 `.card__body` 内追加：
       - 控制条行（与阶段摘要同排或紧邻进度条下方）：左侧 `.muted.truncate` 显示实时摘要（如 `第 2/5 步 · 语音转录 64%`），右侧放切换按钮 `.btn.btn--ghost.jobs-pipe__toggle`（文案 `"展开步骤 (done/total)"` / `"收起步骤 (done/total)"`，属性 `aria-expanded="true/false"`，**零 emoji、零手绘 SVG**）和父操作按钮 `refs.act`；
       - 折叠抽屉容器 `refs.drawer = ui.h("div", { class: "jobs-pipe__drawer", hidden: !expandedPipelines[job.id] })`（**严禁使用 `.card` 类名**）。
     - 在 `fillJobRow(refs, job)` 中：
       - 父任务状态徽章覆盖逻辑：若 `job.status === "running" && job.result && job.result.waiting_merge` → 显示 `.pill.pill--warn` `"待确认合并"`；若 `job.status === "failed" && job.result && job.result.partial_ok` → 显示 `.pill.pill--warn` `"部分完成"`；其余走既有 `ui.statusClass` / `ui.statusText`。
       - 父任务右侧操作按钮 `refs.act`：`running` / `queued` 显示 `"取消"`；`failed` / `canceled` 显示 `"从失败处续跑"`（调 `job.retry`）；`succeeded` 设 `refs.act.hidden = true`（D5-5A）。
       - **就地同步已展开的抽屉**：当 `expandedPipelines[job.id]` 为 `true` 时，根据 `job.result.groups` 就地创建或复用步骤行 DOM（用 `stepRefsByKey` 映射，按 `step_key` 复用节点，刷新进度条宽度、百分比、状态徽章与子步按钮，不重置滚动位置、不折起抽屉）。
       - **子任务事件联动**：在 `syncJobEvent(body, rows, payload)` 中，若收到普通子任务 `job.updated` 且其带 `payload.pipeline_id`（或命中 `foldedIds`），除若当前切在单项 Chip 时更新对应 `rows[job.id]` 外，在「全部」视图下如果其所属父任务 `rows[pid]` 存在且已展开，可即时将子任务的 `progress` / `stage` / `status` 同步进父抽屉对应步骤行并平滑刷新，保证进度丝滑不卡顿。
   - **多集轻分组与子步骤 L2 交互（D4-L2 & D8-M1）**：
     - 当 `groups.length > 1` 时渲染分组容器 `.jobs-pipe__group`（内含 `.jobs-pipe__group-head` 显示分组名与 `done/total`），`groups.length === 1` 时直接渲染该分组的步骤列表，减少无效层级；
     - 每个步骤行 `.jobs-pipe__step` 展示：步骤名（`step.label`）、状态徽章（`pending` → `"待执行"`、`skipped` → `"已跳过"`、`waiting_merge` → `.pill--warn "待确认合并"`、`running` → `.pill--acid "进行中"`、`succeeded` → `.pill--acid "完成"`、`failed` → `.pill--ember "失败"`、`canceled` → `"已取消"`）、迷你进度条 + 百分比、阶段/跳过/失败原因文案（优先 `step.error_message || step.stage`），以及按状态互斥显示的单行操作按钮：
       - `status === "waiting_merge"` → 按钮 `"去确认合并"`（调用 `dialog.close()` 并 `WB.router.go("newtask", { focusPending: res.pending_merge_id || "1" })`）；
       - `(status === "running" || status === "queued") && step.job_id` → 按钮 `"取消"`（调 `WB.rpc("job.cancel", { id: step.job_id })`）；
       - `(status === "failed" || status === "canceled") && step.job_id` → 按钮 `"重试单步"`（`title="仅重跑该单步，不自动续跑后续步骤"`，调 `WB.rpc("job.retry", { id: step.job_id })` 后刷新列表）；
       - 同步/待执行/已跳过/已完成步不展示冗余按钮。
2. **`video_workbench/web/js/pages/newtask.js`**：
   - 在页挂载 / 路由参数读取及 `loadModes()` 完成后，检查路由参数 `params && params.focusPending`：若存在且待合并卡片 `#newtask-merge-card` 已渲染，调用 `scrollIntoView({ behavior: "smooth", block: "center" })` 并聚焦（或短暂高亮提示类，纯 token 边框）。
3. **`video_workbench/web/js/mock.js`**：
   - 在 `JOBS`（或独立 mock 数据生成中）补充 `pipeline.run` 样例，覆盖：
     - 单视频运行中自动化父卡（含已完成/进行中/待执行步，及其被折叠隐藏的子任务）；
     - 多集含 `partial_ok: true` 的父卡（含 `shared_download`、`pj_*` 分组及 `skipped` / `failed` 步）；
     - `waiting_merge: true` 的合并自动化父卡（对应 `PENDING_MERGES`）；
   - mock RPC `job.cancel` 与 `job.retry` 支持对 `pipeline.run` 与带 `pipeline_id` 子任务做出真实同形更新（更新步骤快照并触发事件），同时**不破坏既有 `frontend_test.js` 对 `JOBS` 初始行数的既有前提**（注意检查 `frontend_test.js` 是否对默认 mock `JOBS` 有固定索引/长度依赖，必要时用明确测试夹具或调整不冲突）。
4. **`video_workbench/web/css/app.css`**：
   - 新增 `.jobs-pipe__meta`、`.jobs-pipe__toggle`、`.jobs-pipe__drawer`、`.jobs-pipe__group`、`.jobs-pipe__group-head`、`.jobs-pipe__step`、`.jobs-pipe__step-bar` 等样式；
   - 严格只用 `tokens.css` 变量（背景 `var(--panel-2)`、边框 `var(--line-s)` / `var(--line)`、文字 `var(--text)` / `var(--muted)`、高亮 `var(--acid)` / `var(--ember)`），最小字号 `12px`，双皮肤下对比度均清晰。

---

## 四、分阶段执行流程与子代理派工指令模板（`lead` 直接复制派工）

> **执行纪律**：每阶段遵循 `lead 派发实现子代理 → 自检返回 DONE → lead 派发 spec-and-quality-reviewer 审查 → APPROVED → lead 向用户展示改动与实测证据并等待确认 → 获批后 lead 执行显式 pathspec git commit`。

---

### 阶段 0：`lead` 开工基线核查（`lead` 亲自执行，只读）

1. **检查工作区是否干净（硬闸门）**：
   ```powershell
   cd repo
   git status --porcelain
   git log --oneline -3
   ```
   - **已处置（D10，2026-11-29 用户拍板）**：调研期实测的 18 张 `docs/screenshots/**` 已修改未提交文件，用户决定**还原不入库**，`lead` 已执行 `git checkout -- docs/screenshots/`。现读 `git status --porcelain` 只剩 `?? docs/decisions-pipeline-fold.md` 与 `?? docs/plan-pipeline-fold.md` 两行未跟踪文档，工作区已干净。⇒ 该闸门已通过，阶段 1 可起跑；后续任何阶段若再现脏面，仍须先确认归属。
2. 确认执行环境（遵循 `AGENTS.md`）：
   - 确认 `& "C:\\Users\\b1596\\Desktop\\视频内容总结\\.venv\\Scripts\\python.exe"` 与 `& "C:\\Users\\b1596\\Desktop\\视频内容总结\\.venv\\Scripts\\ruff.exe"` 可用；
   - 跑 Shell 前设置 `$env:PYTHONIOENCODING="utf-8"` 与 `$env:PATH="C:\Program Files\Git\cmd;$env:PATH"`。
3. 跑基线回归核查当前全绿：
   ```powershell
   & "C:\\Users\\b1596\\Desktop\\视频内容总结\\.venv\\Scripts\\python.exe" -m pytest tests/wb/test_task_modes.py tests/wb/test_jobs.py tests/wb/test_web_tristate.py -q
   npm run test:wb
   ```

---

### 阶段 1：派发 `backend-pipeline-implementer` + 审查子代理

#### 4.1 `lead` 派发 `backend-pipeline-implementer` 的 `SubagentContextPacket` 模板

```markdown
### 任务目标（Stage 1 · backend-pipeline-implementer）
为自动化处理模式建立落库父任务 `pipeline.run`（零 `db.py` schema 迁移）、自包含实时步骤快照、等权连续进度、`PARTIAL` 与 `waiting_merge` 状态建模、父子关联上下文注入（无闪现创建时序）、整条取消、断点续跑及单步重试回挂，并补齐后端单测。

### 独占可写文件（Allowed Write Scope）
1. `video_workbench/infra/repo.py`
2. `video_workbench/app/jobs.py`
3. `video_workbench/workers/batch_worker.py`
4. `video_workbench/core/task_modes.py`
5. `video_workbench/app/service.py`
6. `tests/wb/test_task_modes.py`
7. `tests/wb/test_jobs.py`

### 严禁事项（Non-Goals & Hard Red Lines）
- 严禁修改 `video_workbench/infra/db.py`、任何 `video_workbench/web/**` 文件或 `tests/wb/frontend_test.js`。
- 严禁修改既有 `service.*` 业务方法的公开签名（通过 `JobManager.bind_pipeline` 线程局部注入 `pipeline_id`）。
- 严禁对大文件（`repo.py`、`service.py`、`task_modes.py`、`jobs.py`）整写，只准用 `edit` 局部替换并查 `git diff --numstat`。
- 严禁执行 `git add` / `git commit` / `git checkout` / `git reset`。

### 实现规格
严格按照 `docs/plan-pipeline-fold.md` 第 3.1、3.2、3.3 节实施：
1. `repo.py`：在 `_job_target_title` 为 `pipeline.run` 生成 `f"{mode_name} · {title}"`（缺其一取非空项）。
2. `jobs.py`：在 `JobManager` 新增 `bind_pipeline(pipeline_id)` 线程局部上下文管理器，在 `submit` 自动写入 `payload["pipeline_id"]`（非 `pipeline.run` 且尚未指定时）；`retry` 保留原 `payload.pipeline_id`。
3. `batch_worker.py`：在 `make_batch_handler` 中将父 `download.batch` 的 `payload.get("pipeline_id")` 透传进 `shared`，使子 `download.item` 自动带上 `pipeline_id`。
4. `task_modes.py` & `service.py`：
   - 当处理模式 `steps` 非空时，`download_start` / `import_local` / `task_mode_confirm_merge` 先建 `pipeline.run` 再在 `bind_pipeline` 下提交首个子任务；`download_only`（`steps == []`）不建 `pipeline.run`。
   - `pipeline.run` 由 `PipelineCoordinator` 写库并推送含 `result` 快照的 `job.created` / `job.updated`（0.5s 节流 + 状态跃迁即推）/ `job.finished`，不占用 `JobManager` 线程或信号量；`WorkbenchService.close()` 调用 `self.pipelines.shutdown()`。
   - 按 §3.1-B 维护 `groups`、`summary`、`child_job_ids`、`waiting_merge`、`pending_merge_id`、`partial_ok`（区分 `PIPELINE_PARTIAL` 与全败 `PIPELINE_FAILED`）及 §3.3-3 等权连续进度。
   - 实现 `cancel_pipeline(pipeline_id)`、`resume_pipeline(pipeline_id)` 与 `attach_retried_child(pipeline_id, old_job_id, new_job)`，并在 `service.job_cancel` 与 `service.job_retry` 正确路由/触发。
5. `tests/wb/test_task_modes.py` & `tests/wb/test_jobs.py`：补齐全部新行为及边界单测。

### 必跑自检命令（返回时必须贴出完整命令与原始输出）
- `$env:PYTHONIOENCODING="utf-8"; & "C:\\Users\\b1596\\Desktop\\视频内容总结\\.venv\\Scripts\\python.exe" -m pytest tests/wb/test_task_modes.py tests/wb/test_jobs.py -q`
- `& "C:\\Users\\b1596\\Desktop\\视频内容总结\\.venv\\Scripts\\ruff.exe" check video_workbench/infra/repo.py video_workbench/app/jobs.py video_workbench/workers/batch_worker.py video_workbench/core/task_modes.py video_workbench/app/service.py tests/wb/test_task_modes.py tests/wb/test_jobs.py`
- `& "C:\\Users\\b1596\\Desktop\\视频内容总结\\.venv\\Scripts\\ruff.exe" format --check --diff video_workbench/infra/repo.py video_workbench/app/jobs.py video_workbench/workers/batch_worker.py video_workbench/core/task_modes.py video_workbench/app/service.py tests/wb/test_task_modes.py tests/wb/test_jobs.py`
- `git diff --numstat`
```

#### 4.2 阶段 1 审查与确认闸门
1. `backend-pipeline-implementer` 返回 `DONE` 后，`lead` 派发只读 `spec-and-quality-reviewer` 核对 D0–D9、§3.1–§3.3 与上述命令回显。
2. 审查通过（`APPROVED`）后，`lead` 向用户汇报改动清单与测试/`ruff` 原始回显，**暂停等待用户确认**。
3. 获用户确认后，`lead` 执行提交（带显式 pathspec）：
   ```powershell
   git commit -m "feat(pipeline): 后端新增自动化父任务 pipeline.run 快照、整条取消与断点续跑" -- docs/decisions-pipeline-fold.md docs/plan-pipeline-fold.md video_workbench/infra/repo.py video_workbench/app/jobs.py video_workbench/workers/batch_worker.py video_workbench/core/task_modes.py video_workbench/app/service.py tests/wb/test_task_modes.py tests/wb/test_jobs.py
   git log --oneline -1
   ```

---

### 阶段 2：派发 `frontend-jobs-implementer` + 审查子代理

#### 4.3 `lead` 派发 `frontend-jobs-implementer` 的 `SubagentContextPacket` 模板

```markdown
### 任务目标（Stage 2 · frontend-jobs-implementer）
在任务中心「全部」视图实现自动化父任务折叠栏（默认收起 + 摘要副行 + 展开记忆 + 就地更新）、子任务去重与 `C1` 角标、底栏防双算（`7A-2`）、多集轻分组（`M1`）、待确认合并跳转定位及父/子 L2 操作按钮，并补齐 `mock.js` 与纯 token 双皮肤样式。

### 独占可写文件（Allowed Write Scope）
1. `video_workbench/web/js/app.js`
2. `video_workbench/web/js/pages/newtask.js`
3. `video_workbench/web/js/mock.js`
4. `video_workbench/web/css/app.css`

### 严禁事项（Non-Goals & Hard Red Lines）
- 严禁修改任何 `.py` 文件、`video_workbench/web/css/tokens.css` 或 `tests/**`。
- `app.css` 严禁出现 `#RRGGBB` / `rgb()` / `rgba()`，严格使用 `tokens.css` 语义变量；最小字号 12px；正文中零 emoji、零新增手绘 SVG。
- 严禁破坏 `tests/wb/test_web_tristate.py` 两条静态扫描：
  1. `app.js` 不含 `"右下角"`；空态保留 `"还没有任务"` 及 700 字符内 `"跑一个演示任务"` + `"onclick"`；
  2. `applyJobs` 保留 `"var sameSet"` 及 420 字符内 `"jobs.length > 0"` 或 `"showingEmpty"`。
- 折叠栏抽屉、分组、步骤行**严禁使用 `.card` 类名**（保证 `.modal__body .card` 仅指顶层任务卡），且收到进度事件或 3 秒对账时必须就地刷新节点、绝不折叠用户已展开的抽屉。
- 严禁执行 `git add` / `git commit` / `git checkout` / `git reset`。

### 实现规格
严格按照 `docs/plan-pipeline-fold.md` 第 3.4 节实施：
1. `app.js`：`JOB_TYPE_LABELS["pipeline.run"] = "自动化"`；`jobBucket` 对 `pipeline.run` 返 `null`；实现 `collectFoldedChildIds`（「全部」视图过滤折叠子任务、`C1` 角标计数，单项 8 类 Chip 不过滤）；`expandedPipelines` 记忆展开态；`fillJobRow` 支持 `waiting_merge` / `partial_ok` 徽章、父卡「取消 / 从失败处续跑」、折叠抽屉内就地更新（含子任务 `job.updated` 联动刷新）、多集 `groups.length > 1` 轻分组与 L2 步骤按钮（「去确认合并 / 取消 / 重试单步」）。
2. `newtask.js`：支持 `focusPending` 参数，挂载后滚动定位至 `#newtask-merge-card` 并轻量提示聚焦。
3. `mock.js`：补充覆盖进行中、多集 `partial_ok` 与 `waiting_merge` 的 `pipeline.run` 演示数据及 `job.cancel` / `job.retry` mock 响应（不破坏现有 `frontend_test.js` 既有基线假设）。
4. `app.css`：新增 `.jobs-pipe__*` 样式（双皮肤均成立，扁平单层）。

### 必跑自检命令（返回时必须贴出完整命令与原始输出）
- `node -c video_workbench/web/js/app.js`
- `node -c video_workbench/web/js/pages/newtask.js`
- `node -c video_workbench/web/js/mock.js`
- `$env:PYTHONIOENCODING="utf-8"; & "C:\\Users\\b1596\\Desktop\\视频内容总结\\.venv\\Scripts\\python.exe" scripts/check_colors.py`
- `$env:PYTHONIOENCODING="utf-8"; & "C:\\Users\\b1596\\Desktop\\视频内容总结\\.venv\\Scripts\\python.exe" -m pytest tests/wb/test_web_tristate.py -q`
- `git diff --numstat`
```

#### 4.4 阶段 2 审查与确认闸门
1. `frontend-jobs-implementer` 返回 `DONE` 后，`lead` 派发 `spec-and-quality-reviewer` 核对 §1.3、§3.4 与 `DESIGN.md`。
2. 审查通过（`APPROVED`）后，`lead` 向用户汇报改动与自检原始回显，**暂停等待用户确认**。
3. 获用户确认后，`lead` 执行提交：
   ```powershell
   git commit -m "feat(web): 任务中心「全部」支持自动化父任务折叠栏、多集轻分组与L2操作" -- video_workbench/web/js/app.js video_workbench/web/js/pages/newtask.js video_workbench/web/js/mock.js video_workbench/web/css/app.css
   git log --oneline -1
   ```

---

### 阶段 3：派发 `parity-test-implementer` + 审查子代理

#### 4.5 `lead` 派发 `parity-test-implementer` 的 `SubagentContextPacket` 模板

```markdown
### 任务目标（Stage 3 · parity-test-implementer）
补齐任务中心自动化折叠栏前端契约测试、%TEMP% 牙齿验红证明与双皮肤双尺寸真浏览器截图（覆盖默认收起态、单集展开态、多集分组/部分完成/待合并态），并跑通全量验证。

### 独占可写文件（Allowed Write Scope）
1. `tests/wb/frontend_test.js`
2. `scripts/shoot_wb.py`

### 严禁事项（Non-Goals & Hard Red Lines）
- **严禁修改 `video_workbench/**` 下任何产品代码**！如发现产品缺陷，立即停止并返回 `BLOCKED` + 复现栈，交由 `lead` 派回对应实现子代理修复。
- 严禁删减既有测试用例（`_jobBucket`、`_countJobs`、就地更新 `after === row`、3 秒对账、空态按钮、焦点回退、`error_message`）。
- 牙齿验红只准在 `%TEMP%` 临时副本做，绝不改坏工作区产品文件。
- 严禁执行 `git add` / `git commit` / `git checkout` / `git reset`。

### 实现规格
1. `tests/wb/frontend_test.js`：
   - 保留并验证 `WB._jobBucket({ type: "pipeline.run" }) === null` 与 `WB._countJobs` 忽略 `pipeline.run`（底栏不双算）。
   - 新增契约测试覆盖：
     - 「全部」视图折叠去重（子任务不重复出现）与 `C1` 角标等于顶层卡片数；切换单项分类 Chip（如 `transcribe`）时子任务照常平铺且计数准确；
     - 折叠栏默认收起 + 摘要副行显示，展开后显示步骤进度、同步步（`publish.note`）与 `skipped` 原因；
     - 收到父/子任务 `job.updated` 与 3 秒对账时，父 `.card` 节点引用不变且已展开的抽屉**不被折叠**、进度就地刷新；
     - 多集轻分组（`.jobs-pipe__group`）、`partial_ok`「部分完成」徽章与 `waiting_merge`「待确认合并」+ 点击「去确认合并」跳转至 `newtask` 定位待合并卡片；
     - 父卡「取消」/「从失败处续跑」与子步「重试单步」RPC 载荷正确。
   - 在 `%TEMP%` 下对至少 2 条核心新判据做故意改坏验红（牙齿证明）并贴出红/绿两份输出。
2. `scripts/shoot_wb.py`：
   - 补充任务中心折叠栏截图场景（默认收起、展开单集、展开多集分组/待合并），覆盖 `1440×900` 与 `1100×720`、`ark` 与 `exhibition` 双皮肤，输出至 `build/shots/task-list/`（确认不留脏在跟踪目录）。

### 必跑自检命令（返回时必须贴出完整命令与原始输出）
- `$env:PYTHONIOENCODING="utf-8"; $env:PATH="C:\Program Files\Git\cmd;$env:PATH"`
- `& "C:\\Users\\b1596\\Desktop\\视频内容总结\\.venv\\Scripts\\python.exe" scripts/check_colors.py`
- `npm run test:wb`
- `& "C:\\Users\\b1596\\Desktop\\视频内容总结\\.venv\\Scripts\\python.exe" -m pytest tests/wb -q`
- `& "C:\\Users\\b1596\\Desktop\\视频内容总结\\.venv\\Scripts\\ruff.exe" check .`
- `& "C:\\Users\\b1596\\Desktop\\视频内容总结\\.venv\\Scripts\\ruff.exe" format --check --diff .`
```

#### 4.6 阶段 3 审查、`de-slop` 审图与确认闸门
1. `parity-test-implementer` 返回 `DONE` 后，`lead` 派发 `spec-and-quality-reviewer` 审测试覆盖度与 `ruff` 三数，并由 `lead` 逐张 `read_file` 核查新截图（对照 `DESIGN.md` 第 4 节 `de-slop` 清单、双皮肤对比度、1100 窄窗无横向溢出）。
2. 审查通过后，`lead` 按 `prove-it` 格式向用户汇报「各子代理产出 / 全量测试与 `ruff` 原始回显 / 牙齿验红证据 / 审图结论 / 未覆盖边界」，**暂停等待用户确认**。
3. 获用户确认后，`lead` 执行提交：
   ```powershell
   git commit -m "test(jobs): 补充自动化折叠栏前端契约测试、牙齿验证与双皮肤截图" -- tests/wb/frontend_test.js scripts/shoot_wb.py
   git log --oneline -1
   ```

---

### 阶段 4：`lead` 版本发布（仅在阶段 3 获用户验收确认后执行）

1. 将 `video_workbench/__init__.py` 的 `__version__` 从 `"0.4.0"` 抬升为 `"0.4.1"`。
2. 跑版本一致性校验：`& "C:\\Users\\b1596\\Desktop\\视频内容总结\\.venv\\Scripts\\python.exe" -m pytest tests/wb/test_version_owner.py -q`。
3. 如用户指示同步产出发布包，跑 `scripts/build_wb.py` + `scripts/accept_frozen_package.py` 验证冻结包。
4. 显式提交并打 tag、推送 GitHub、创建 Release（注意代理 `http://127.0.0.1:7897`）：
   ```powershell
   git commit -m "chore(release): 抬版本号 0.4.0 -> 0.4.1" -- video_workbench/__init__.py
   git log --oneline -1
   $env:HTTP_PROXY="http://127.0.0.1:7897"
   $env:HTTPS_PROXY="http://127.0.0.1:7897"
   git tag -a v0.4.1 -m "v0.4.1: 任务中心自动化任务折叠栏"
   git push origin main --tags
   gh release create v0.4.1 --title "v0.4.1 任务中心自动化任务折叠栏" --notes "..."
   ```
