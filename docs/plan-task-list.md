# 任务列表（任务中心）分类与视频名称改版 · 执行计划书（交 DeepSeek 智能体团队执行）

> 版本：v1.1（2026-11-23 · 智能体团队协作版）
> 执行者：DeepSeek（由主控代理 `lead` 统筹，开启智能体团队协作 / 子代理分派模式执行；无前序对话上下文亦可直接按本文逐阶段派工执行）
> 权威决策依据：`docs/decisions-task-list.md`（D0–D8，已全部逐项确认）
> 协作方法论依据：`subagent-driven-development` + `AGENTS.md`（第六、七节多成员协作纪律）
> 界面规范依据：`DESIGN.md`（纯 token、双皮肤、`de-slop` 减法清单）

---

## 一、目标、架构与改动边界

### 1.1 目标
解决现有任务中心「所有任务只显示 `中文类型 · 英文type`、看不出对应哪个视频」以及「所有任务混在一个平铺列表、且漏配 8 种后端任务类型」的问题，实现三处联动改版（D1–D7）：
1. **每条任务附上视频/目标名称（`target_title`）**：
   - 后端在 `repo.py` 的 `job_get` / `job_list` 唯一读出口统一计算并装饰 `target_title` 字段（优先查 `wb_project.title`，下载任务与跨视频/系统任务按 `payload` / `result` 规则提取），让 `job.list`、`app.bootstrap`、`job.get/cancel/retry` 与 `job.created` / `job.finished` 事件天然携带 `target_title`。
   - 前端「任务中心」任务行采用**格式 B**：左侧前置任务类型小标签（`.pill`，如 `语音转录`）+ 视频/目标名称主标题（单行截断 `.truncate` + `title` 悬停全名）+ 状态标签（`.pill`），彻底去掉面向开发者的 `· download.item` 等内部英文 `type` 后缀。
   - 前端「新建任务 → 最近下载」卡片（`newtask.js`）将原先裸露的 `job_xxxx` ID 主标题替换为 `job.target_title || job.id`。
2. **任务列表增加 8 大分类 Chips + 底栏按需简报 + 单集下载父任务去重**：
   - 任务中心弹窗顶部增加横向分类 Chips（复用 `.lib-chips` / `.lib-chip` 胶囊样式，带数量角标，零计数也可点击）：`全部` / `下载` / `转录` / `字幕` / `总结` / `切片` / `导出` / `合并` / `系统`。
   - 批量下载（`download.batch`）仅含 **1 集**时，在任务中心与底栏状态条隐藏该父任务，只展示/计数对应的 `download.item` 子任务；多集（> 1 集）时保留父任务与子任务。
   - 底栏状态条（`#status-jobs-text`）改为动态按需显示：无在跑/排队任务时显示 `无进行中任务`；有任务在跑/排队时按 8 类顺序只拼接非零项（如 `下载 2 · 转录 1`）。
   - 任务列表容量从「后端 50 / 前端 30」提升至「后端 100 / 前端 100」。

### 1.2 改动范围围栏（Scope Fence）与子代理所有权映射

**允许改动清单（每个文件有且仅有 1 个写入责任人，严禁跨界写）**：
| 文件 | 动作 | 唯一写入所有者（Owner） | 职责 |
|---|---|---|---|
| `video_workbench/infra/repo.py` | 修改 | 子代理 `backend-implementer` | 新增 `_decorate_jobs`，在 `job_get` 与 `job_list` 唯一出口统一补充 `target_title` 与 `batch_total` |
| `video_workbench/app/service.py` | 修改 | 子代理 `backend-implementer` | `job_list` 默认 `limit` 从 `50` 升至 `100`；`app_bootstrap` 中 `jobs` 的 `limit` 从 `20` 升至 `100` |
| `tests/wb/test_jobs.py` | 修改 | 子代理 `backend-implementer` | 新增后端 `target_title` 与 `batch_total` 装饰覆盖测试 |
| `video_workbench/web/index.html` | 修改 | 子代理 `frontend-implementer` | `#status-jobs-text` 静态初始文案改为 `无进行中任务` |
| `video_workbench/web/js/app.js` | 修改 | 子代理 `frontend-implementer` | 16 种任务中文标签与 8 类分桶；状态条非零动态文案；单集 `download.batch` 过滤；任务中心顶部 9 个分类 Chips 切换；格式 B 任务行；容量上限 100；保持就地更新 DOM 不闪烁 |
| `video_workbench/web/js/pages/newtask.js` | 修改 | 子代理 `frontend-implementer` | 「最近下载」行标题优先显示 `job.target_title`（悬停 `title` 保留 `job.id`） |
| `video_workbench/web/js/mock.js` | 修改 | 子代理 `frontend-implementer` | 给演示 `JOBS` 及各 `*_JOB` 补齐与真后端一致的 `target_title` 与 `batch_total` |
| `video_workbench/web/css/app.css` | 修改 | 子代理 `frontend-implementer` | 补充任务中心分类 Chips 与任务行标题排布的轻量样式（纯 `tokens.css` 变量，零硬编码颜色） |
| `tests/wb/frontend_test.js` | 修改 | 子代理 `parity-test-implementer` | 同步 `_jobBucket`（8 类）、`_countJobs`（8 类 + 单集批次去重）、状态条文案、分类 Chips 切换与格式 B 标题断言；保留全部既有断言 |
| `scripts/shoot_wb.py` | 修改 | 子代理 `parity-test-implementer` | 增加任务中心弹窗截图场景（1440/1100 × `ark`/`exhibition` + 分类切换态） |
| `video_workbench/__init__.py` | 阶段 4 抬版本 | 主控 `lead` | 仅在阶段 3 获用户验收确认后，将当前版本号 patch + 1 |

**严禁改动清单（所有智能体共守的硬红线）**：
- `video_workbench/infra/db.py`（**零 schema 迁移**：不改 `wb_job` 表结构，不在数据库加新列；`target_title` 由 `repo.py` 读侧关联 `wb_project` 与 `payload_json` 现算）。
- `video_workbench/app/jobs.py`、`video_workbench/workers/*`（不改动任务线程调度、信号量、取消/重试状态机）。
- `video_workbench/web/css/tokens.css`（不新增颜色变量）。
- `bili_scribe/` 与全部字节锁定路径（`resources/prompts/*.txt` 等）。

### 1.3 必须遵守的既有测试与静态扫描契约
1. **`tests/wb/test_web_tristate.py` 静态扫描契约**：
   - `test_jobs_empty_state_offers_the_action_instead_of_pointing_at_it`：会剥除 `app.js` 注释后查找字面量 `"还没有任务"`，并断言其后 700 字符窗口内包含 `"跑一个演示任务"` 和 `"onclick"`，且全文件代码不含 `"右下角"`。因此 `app.js` 的空态分支**必须原样保留 `"还没有任务"` 字面量与紧随其后的 `"跑一个演示任务"` 按钮构造**。
   - `test_an_empty_job_list_is_not_treated_as_unchanged`：会在 `app.js` 中查找 `"var sameSet"`，并断言其后 420 字符内包含 `"jobs.length > 0"` 或 `"showingEmpty"`。因此 `applyJobs` 中**必须保留 `var sameSet` 命名与 `showingEmpty` / `jobs.length > 0` 判据**。
2. **`tests/wb/frontend_test.js` DOM 结构契约**：
   - `任务中心：事件丢了也能靠对账纠正过来`（约 L3311）通过 `body.querySelectorAll(".card")[0]` 获取第一条任务行，并断言对账前后 `after === row`（同一 DOM 节点引用）。因此：
     1. 任务中心分类 Chips 容器**严禁使用 `.card` 类名**（使用 `.lib-chips.jobs-chips`），确保 `.modal__body` 内第一个 `.card` 永远是第一条任务行；
     2. 进度事件（`syncJobEvent`）和同一任务集合对账（`applyJobs` 的 `sameSet === true` 分支）时，**只允许就地更新分类 Chip 的 `.lib-chip__count.textContent` 和各任务行的 `fillJobRow(refs, job)`，严禁清空重建列表容器**。
   - `提醒设计：任务中心显示中文任务名与失败原因（error_message）`（约 L3542）会注入一条不含 `target_title` 的合成任务 `{ id: "job_fail_reason", type: "clip.export", status: "failed", error_message: "编码器初始化失败" }` 并断言 `row.textContent.indexOf("导出切片") >= 0`。前置类型标签显示 `"导出切片"` 即可天然满足。

### 1.4 TDD Route
- `mode`: `auto` → `decision`: `light`
- 理由：不涉及 DB schema 迁移或任务状态机并发语义改动；后端 `repo.py` 读侧装饰纯函数由 `tests/wb/test_jobs.py` 覆盖，前端分桶/计数/Chips/DOM 就地更新由 `tests/wb/frontend_test.js`、`test_web_tristate.py`、`test_web_tristate_ui.py` 与多尺寸真浏览器截图联合验证。

---

## 二、智能体团队协作架构与子代理分工规范（D8）

> **硬性执行要求**：DeepSeek 主代理（`lead`）**必须**使用子代理/智能体团队工具（如 `invoke_subagent` / `swarm` / 子代理派发能力）将实现、测试与审查工作拆派给下述 4 个专职子代理角色执行，**严禁 `lead` 单线程包办所有代码编写**。

### 2.1 团队角色编制与职责矩阵

| 角色代号 | 角色定位 | 独占可写文件（Write Scope） | 禁区（Hard Non-Goals） | 交付物与停止条件（Stop Condition） |
|---|---|---|---|---|
| **`lead`**（主代理） | 团队协调者 & 唯一 Git/用户接口 Owner | 仅阶段 4 的 `video_workbench/__init__.py` | 阶段 1–3 不直接手改业务/测试代码；不跳过审查或用户确认闸门 | 阶段 0 基线快照 → 派发子代理 → 派发审查子代理 → 向用户汇报并等待确认 → 显式 `-- <paths>` 提交 Git → 阶段 4 抬版本发 Release |
| **`backend-implementer`** | 后端数据装饰与容量提升子代理（阶段 1） | `video_workbench/infra/repo.py`<br>`video_workbench/app/service.py`<br>`tests/wb/test_jobs.py` | 严禁碰 `db.py`、`jobs.py`、任何前端 `.js/.css/.html`；**严禁执行任何 `git commit / checkout / reset`** | 完成 `_decorate_jobs` 与 `limit=100`；`pytest tests/wb/test_jobs.py` 全绿；`ruff check` 与 `ruff format --check --diff` 在这 3 个文件上 0 报错；返回 `DONE` + 命令原始回显 |
| **`frontend-implementer`** | 前端任务中心 8 分类、格式 B 视频名与状态条子代理（阶段 2） | `video_workbench/web/index.html`<br>`video_workbench/web/js/app.js`<br>`video_workbench/web/js/pages/newtask.js`<br>`video_workbench/web/js/mock.js`<br>`video_workbench/web/css/app.css` | 严禁碰任何 `.py` 文件、严禁碰 `tests/wb/frontend_test.js` 或 `tokens.css`；**严禁执行任何 `git commit / checkout / reset`** | 完成 §3.1、§3.3–§3.6 全部前端与 mock/CSS 改动；3 个 JS 文件 `node -c` 0 错；`check_colors.py` 全绿；`pytest tests/wb/test_web_tristate.py` 全绿；返回 `DONE` + 命令原始回显 |
| **`parity-test-implementer`** | 前端契约测试、牙齿验红与视觉截图子代理（阶段 3） | `tests/wb/frontend_test.js`<br>`scripts/shoot_wb.py` | **严禁修改 `video_workbench/**` 下任何产品代码**（若发现产品代码缺陷，只准报 `BLOCKED` 交 `lead` 派回给实现子代理）；牙齿验红只准在 `%TEMP%` 副本做；**严禁 `git commit`** | 完成 `frontend_test.js` 同步与新增用例；在 `%TEMP%` 证明新判据有牙；更新并跑通 `shoot_wb.py` 产出双皮肤双尺寸截图；`npm run test:wb` 与 `pytest tests/wb` 全绿；返回 `DONE` + 证据路径 |
| **`spec-and-quality-reviewer`** | 独立规格合规与代码质量审查子代理（阶段 1/2/3 各调一次） | **无（纯只读 Read-Only）** | 严禁修改任何文件、严禁运行写盘命令 | 对当前阶段的 `git diff` 与测试回显依次执行：① **Spec Compliance 审查**（对照 D0–D8 与第 3 节逐项勾稽）；② **Code Quality & De-Slop 审查**（对照 `AGENTS.md` 与 `DESIGN.md`）。全部通过才签发 `APPROVED`；有问题列出精确符号名与修复项退回 `lead` |

### 2.2 团队协作的五条铁律（源自 `AGENTS.md` 第六节与 `subagent-driven-development`）
1. **Git 写操作收口于 `lead` 一人**：任何子代理（`*-implementer` / `reviewer`）都**不许**跑 `git commit`、`git reset`、`git checkout`、`git restore` 或用开工前快照覆盖工作区文件。`lead` 在每个阶段验收后必须用 `git commit -m "消息" -- <显式文件列表>` 提交，并用 `git log --oneline -1` 现读核验。
2. **上下文包（`SubagentContextPacket`）自包含投递**：子代理看不到 `lead` 的历史对话。`lead` 派发每个子代理时，必须按本文第四节给出的**派工指令模板**把该子代理需要的规格全文、允许改的文件列表、禁区、验收命令一次性喂给子代理，不要只写一句「去读计划书第几节」。
3. **双阶段审查闭环（Two-Stage Review Loop）**：每个阶段的实现子代理报 `DONE` 后，`lead` 必须唤醒 `spec-and-quality-reviewer` 先审规格合规、再审代码质量。若审查发现漏项或违规，`lead` 将问题派回原实现子代理修复并重新审查，直到拿到 `APPROVED`，才可进入用户确认闸门。
4. **阶段 1 与阶段 2 的并行/串行策略**：
   - 由于 `backend-implementer`（3 个 Python 文件）与 `frontend-implementer`（5 个 Web 文件）的**可写文件集合 100% 不相交**，且前后端接口契约（`job.target_title: str` + `job.batch_total: int`）已在 §3.2 完全钉死：
   - **默认稳妥路径（串行分阶段确认）**：按「阶段 1 派 `backend-implementer` → 审查 → 用户确认并 commit 阶段 1 → 阶段 2 派 `frontend-implementer` → 审查 → 用户确认并 commit 阶段 2」推进，严格对齐用户规则「每做完一个小功能，先让我确认，再用 Git 存档」。
   - **若用户明确授权阶段 1 与阶段 2 并行派发**：`lead` 可同时并行启动 `backend-implementer` 和 `frontend-implementer`，待两者均通过 `spec-and-quality-reviewer` 审查后，向用户分块展示前后端两份证据，获确认后按各自独立的 pathspec 分两笔 commit 入库。
5. **大文件局部编辑与牙齿隔离**：改 `repo.py`（1511 行）、`service.py`（7856 行）、`app.js`（860 行）、`mock.js`（3082 行）、`app.css`（2779 行）、`frontend_test.js`（3681 行）时，所有子代理**严禁「read 全文 + write 整写」**，只准用 `edit` 局部替换，改完必查 `git diff --numstat`。牙齿（故意改坏验红）只准在 `%TEMP%` 下的临时副本或通过环境变量重定向执行，绝不改坏工作区文件。

---

## 三、后端与前端详细技术规格

### 3.1 全部 16 种任务类型的中文名与 8 大分类映射表（D2、D4）

前端 `app.js` 中统一维护一张权威映射表（同时兼容历史测试/mock 用过的别名键）：

| 分类 Key | 分类中文名 | 包含的 `job.type` | 任务类型中文标签（`JOB_TYPE_LABELS`） |
|---|---|---|---|
| `download` | 下载 | `download.item`<br>`download.batch` | `单条下载`<br>`批量下载` |
| `transcribe` | 转录 | `transcribe`（兼容别名 `transcribe.run`） | `语音转录` |
| `subtitle` | 字幕 | `subtitle.optimize`<br>`subtitle.translate` | `字幕优化`<br>`字幕翻译` |
| `summary` | 总结 | `summary.run`<br>`summary.collection` | `内容总结`<br>`合集总结` |
| `clip` | 切片 | `clip.analyze`（兼容别名 `clip.candidates`）<br>`clip.focus`<br>`clip.copy`<br>`clip.export`<br>`clip.deliver` | `生成切片候选`<br>`主体检测`<br>`切片文案`<br>`导出切片`<br>`交付剪辑` |
| `export` | 导出 | `video.export`（兼容别名 `subtitle.export`） | `视频导出`（`subtitle.export` 映射为 `字幕导出`） |
| `merge` | 合并 | `merge.run` | `合并片段` |
| `system` | 系统 | `model.download`<br>`cuda.install`（兼容别名 `transcribe.cuda.install`）<br>`dev.demo` | `模型下载`<br>`安装 CUDA`<br>`演示任务` |

- **9 个分类 Chips 固定顺序**：
  `all`（全部）→ `download`（下载）→ `transcribe`（转录）→ `subtitle`（字幕）→ `summary`（总结）→ `clip`（切片）→ `export`（导出）→ `merge`（合并）→ `system`（系统）。
- `WB._jobBucket(job)` 返回上述 8 个分类 key 之一（`download` / `transcribe` / `subtitle` / `summary` / `clip` / `export` / `merge` / `system`）；若遇到空对象或未知类型则返回 `null`。

### 3.2 后端 `target_title` 与 `batch_total` 唯一计算规则（D3、D6）

在 `video_workbench/infra/repo.py` 中新增内部辅助方法 `_decorate_jobs(self, rows: list[dict[str, Any]]) -> list[dict[str, Any]]`，并在 `job_get`（单条包装为 `self._decorate_jobs([row])[0]`）与 `job_list`（`return self._decorate_jobs(rows)`）返回前统一调用：

1. **批量查询关联项目标题（避免 N+1 SQL）**：
   - 收集 `rows` 中所有非空的 `project_id` 候选：
     - `row.get("project_id")`
     - `row.get("payload", {}).get("project_id")`（若 `payload` 为 `dict`）
     - `row.get("result", {}).get("project_id")`（若 `result` 为 `dict`）
   - 若候选集合 `pids` 非空，用一条 `SELECT id, title FROM wb_project WHERE id IN (...)` 查出 `project_titles = {str(r["id"]): str(r.get("title") or "").strip() for r in ...}`。
2. **逐行计算 `target_title`（按 `job_type = str(row.get("type") or "")` 分支）**：
   - **分支 A：`job_type == "download.item"`（单集下载）**：
     - 取 `item = payload.get("item") if isinstance(payload.get("item"), dict) else {}`。
     - 主名：`base = str(item.get("title") or payload.get("title") or project_titles.get(pid, "") or item.get("bvid") or payload.get("bvid") or "").strip()`。
     - 分P信息：`page_count = int(item.get("page_count") or payload.get("page_count") or 0)`，`page = int(item.get("page") or payload.get("page") or 1)`，`part_title = str(item.get("part_title") or "").strip()`。
     - 若 `page_count > 1` 或（`part_title` 非空且 `part_title != base`）：
       - 若 `part_title` 非空且 `part_title != base`：`f"{base} · P{page} {part_title}"`（若 `base` 为空则 `f"P{page} {part_title}"`）；
       - 否则：`f"{base} · P{page}"`（若 `base` 为空则 `f"P{page}"`）。
     - 否则：`base`。
   - **分支 B：`job_type == "download.batch"`（批量下载父任务）**：
     - 取 `items = payload.get("items") if isinstance(payload.get("items"), list) else []`；
     - 取 `res_items = result.get("items") if isinstance(result, dict) and isinstance(result.get("items"), list) else []`。
     - 计算批次总集数：
       `total = len(items) or int(payload.get("page_count") or 0) or (int(result.get("total") or 0) if isinstance(result, dict) else 0) or len(res_items)`
     - 写入 `row["batch_total"] = int(total)`。
     - 提取首集名 `first_title`：优先从 `items[0]`（若为 `dict`）取 `title` / `part_title` / `bvid`，否则从 `res_items[0]`（若为 `dict`）取 `title` / `bvid`。
     - 提取合集/批次标题 `col = str(payload.get("collection_title") or payload.get("title") or "").strip()`。
     - 若 `total == 1`：`target_title = col or first_title`。
     - 若 `total > 1`：
       - 若 `col` 非空：`target_title = f"{col}（共 {total} 集）"`；
       - 若 `col` 为空但 `first_title` 非空：`target_title = f"{first_title} 等 {total} 集"`；
       - 否则：`target_title = f"共 {total} 集"`。
     - 若 `total == 0`：`target_title = col or first_title`。
   - **分支 C：关联了单视频项目的任务（`pid` 在 `project_titles` 中且 `project_titles[pid]` 非空）**：
     - `target_title = project_titles[pid]`。
   - **分支 D：跨视频 / 系统任务 / 无项目兜底**：
     - `job_type == "summary.collection"`：`col = str(payload.get("collection") or "").strip()` → `f"合集：{col}" if col else ""`；
     - `job_type == "merge.run"`：`dest_name = Path(str(payload.get("dest") or "")).name`，`cnt = len(payload.get("items") or []) if isinstance(payload.get("items"), list) else 0` → 若 `dest_name` 与 `cnt` 都有则 `f"{dest_name}（{cnt} 段）"`，只有 `dest_name` 则 `dest_name`，只有 `cnt` 则 `f"共 {cnt} 段"`，否则 `""`；
     - `job_type == "model.download"`：`name = str(payload.get("name") or "").strip()` → `f"模型：{name}" if name else ""`；
     - `job_type in ("cuda.install", "transcribe.cuda.install")`：`"CUDA 运行库"`；
     - `job_type == "dev.demo"`：`"环境自检"`；
     - 其余兜底：`str(payload.get("title") or "").strip()`（若 `job_type in ("clip.export", "clip.deliver", "video.export")` 且无项目标题时，可用 `Path(str(payload.get("output") or "")).name` 兜底）。
3. 写入 `row["target_title"] = target_title`。

### 3.3 单集 `download.batch` 父任务的过滤规则（D6）

在 `video_workbench/web/js/app.js` 中定义纯函数 `batchTotalOf(job)` 与 `isHiddenSingleBatch(job)`：
```js
function batchTotalOf(job) {
  if (!job) return 0;
  if (typeof job.batch_total === "number" && job.batch_total > 0) return job.batch_total;
  var p = job.payload;
  if (p && Array.isArray(p.items) && p.items.length > 0) return p.items.length;
  if (p && typeof p.page_count === "number" && p.page_count > 0) return p.page_count;
  var r = job.result;
  if (r && typeof r.total === "number" && r.total > 0) return r.total;
  if (r && Array.isArray(r.items) && r.items.length > 0) return r.items.length;
  return 0;
}

function isHiddenSingleBatch(job) {
  return jobKind(job) === "download.batch" && batchTotalOf(job) === 1;
}
```
- **作用点 1（任务中心弹窗列表）**：过滤掉 `isHiddenSingleBatch(job)` 后再做分类计数、分类过滤与 `.slice(0, 100)`。
- **作用点 2（底栏状态条 `WB._countJobs`）**：遇到 `isHiddenSingleBatch(job)` 跳过不计入 `counts.download`，消除下 1 集视频时底栏显示 `下载 2` 的问题。
- **作用点 3（「新建任务 → 最近下载」`newtask.js`）**：**不调用** `isHiddenSingleBatch`，照常展示全部最近 `download.batch` 记录。

### 3.4 底栏状态条（`#status-jobs-text`）规格（D5）

1. `WB._countJobs(rows)` 返回包含全部 8 个分类计数的对象：
   `{ download: 0, transcribe: 0, subtitle: 0, summary: 0, clip: 0, export: 0, merge: 0, system: 0 }`。
   只统计 `(job.status === "running" || job.status === "queued") && !isHiddenSingleBatch(job)` 的任务。
2. `refreshJobText(payload)` 生成文案：
   - 按固定顺序 `[["download", "下载"], ["transcribe", "转录"], ["subtitle", "字幕"], ["summary", "总结"], ["clip", "切片"], ["export", "导出"], ["merge", "合并"], ["system", "系统"]]` 检查 `counts[key]`。
   - 收集所有 `counts[key] > 0` 的片段 `label + " " + counts[key]`。
   - 若有非零项：`text = parts.join(" · ")`，`#status-dot` 设 `data-active="true"`。
   - 若全为 0：`text = "无进行中任务"`，`#status-dot` 设 `data-active="false"`。
3. `mergeJob(incoming)` 合并保护：
   - 当 `job.updated` 推来扁平进度对象 `{id, status, stage, progress}` 时，`incoming` 不含 `target_title`、`batch_total`、`type`、`payload`。
   - `mergeJob` 合并时，若 `incoming.target_title` 为空而旧 `job.target_title` 非空，必须保留旧 `job.target_title`（`batch_total`、`type`、`payload` 同理）。

### 3.5 任务中心弹窗（`openJobsModal`）分类 Chips 与格式 B 任务行规格（D2、D3、D4、D7）

1. **弹窗内部 DOM 结构（严格守住 `frontend_test.js` 就地更新与 `.card` 查询契约）**：
   - `openJobsModal()` 创建 `body = ui.h("div", { class: "col jobs-modal", style: "gap:12px" })`。
   - 内部创建两个持久子容器：
     - `chipsBar = ui.h("div", { class: "lib-chips jobs-chips" })`（顶部 9 个分类 Chip 按钮，`chipRefs[key] = { btn, countEl }`）
     - `listHost = ui.h("div", { class: "col jobs-list", style: "gap:10px" })`（下方任务卡片或空态/加载/错误容器）
   - **关键契约**：`chipsBar` 绝不使用 `.card` 类名，从而保证 `body.querySelectorAll(".card")[0]` 永远命中 `listHost` 里的第一条任务行卡片！
2. **顶部 9 个分类 Chips（零计数始终可点）**：
   - 9 项列表：`all`（全部）、`download`（下载）、`transcribe`（转录）、`subtitle`（字幕）、`summary`（总结）、`clip`（切片）、`export`（导出）、`merge`（合并）、`system`（系统）。
   - 每个 Chip 按钮带 `dataset: { jobCategory: cat.key }`，内部为 `[ui.h("span", { text: cat.label }), ui.h("span", { class: "lib-chip__count", text: "0" })]`。
   - **D7.1 约束**：计数为 0 时**不加 `disabled` 属性、不加 `.is-zero` 类名**，点击任意 Chip 立即切换 `activeCategory = cat.key` 并调用 `applyJobs(body, rows, state.jobs)`。
   - 每次 `applyJobs` 或 `syncJobEvent` 时，按 `allJobs`（已过滤 `isHiddenSingleBatch`、最多 100 条）统计各分类总数，**就地更新** `chipRefs[key].countEl.textContent` 与 `chipRefs[key].btn.classList.toggle("is-active", activeCategory === key)`。
3. **任务行（格式 B：`[任务类型标签] 视频名称`）**：
   - 在 `jobRow(job, repaint)` 与 `fillJobRow(refs, job)` 中：
     - 第一行左侧：`ui.h("div", { class: "row jobs-row__head" }, [typeBadge, title, pill])`
       - `typeBadge`：`ui.h("span", { class: "pill jobs-row__type" })` → `jobTypeLabel(kind)`（如 `"单条下载"`、`"语音转录"`、`"导出切片"`）；若 `!kind` 则 `hidden = true`。
       - `title`：`ui.h("span", { class: "jobs-row__title truncate" })` → `var displayTitle = String(job.target_title || "").trim() || jobTypeLabel(kind) || String(job.id || ""); refs.title.textContent = displayTitle; refs.title.title = displayTitle;`
       - `pill`：`ui.statusPill(job.status)`（状态标签）。
     - 第一行右侧：`percent`（`span.mono.muted`）。
     - 第二行：`.progress` > `.progress__bar`。
     - 第三行：左侧 `stage`（阶段文案或 `error_message`），右侧 `act`（取消/重试按钮）。
4. **空态与 `sameSet` 就地更新规则（守住 `test_web_tristate.py` 两条静态扫描）**：
   - 在 `applyJobs` 中：
     ```js
     var allJobs = preferFresher(list).filter(function (j) { return !isHiddenSingleBatch(j); }).slice(0, 100);
     state.jobs = allJobs;
     refreshJobText(null);
     updateCategoryChips(allJobs);
     var jobs = activeCategory === "all"
       ? allJobs
       : allJobs.filter(function (j) { return jobBucket(j) === activeCategory; });
     var showingEmpty = !jobs.length && !!listHost.querySelector(".empty:not(.empty--loading)");
     var sameSet =
       (showingEmpty && listHost.getAttribute("data-empty-cat") === activeCategory) ||
       (jobs.length > 0 &&
         jobs.length === Object.keys(rows).length &&
         jobs.every(function (job) { return !!rows[job.id]; }));
     if (sameSet) {
       jobs.forEach(function (job) { fillJobRow(rows[job.id], job); });
       if (done) done();
       return;
     }
     ```
   - 当 `!jobs.length` 时（**必须保持字面量 `"还没有任务"` 与紧随其后 700 字符内的 `"跑一个演示任务"` + `"onclick"`**）：
     ```js
     var emptyTitle = activeCategory === "all"
       ? "还没有任务"
       : "还没有任务（" + categoryLabel(activeCategory) + "）";
     frag.appendChild(
       ui.empty(
         emptyTitle,
         "下载 / 转录 / 导出跑起来之后会出现在这里，可以取消、重试、看进度。",
         ui.h("button", {
           class: "btn",
           type: "button",
           text: "跑一个演示任务",
           title: "验证进度 / 取消 / 重试三条链路（Phase 0 自检）",
           onclick: function () { submitDemo(); }
         })
       )
     );
     ```

### 3.6 「新建任务 → 最近下载」卡片规格（D1、D3、D6）
在 `video_workbench/web/js/pages/newtask.js` 的 `paintRecent()`（约 L241–247）中：
- 将原先只显示 `String(job.id || "")` 的节点改为：
  ```js
  var batchTitle = String(job.target_title || "").trim() || String(job.id || "");
  ```
  `ui.h("span", { class: "nt-recent__id truncate", text: batchTitle, title: job.id ? (batchTitle + " (" + job.id + ")") : batchTitle })`。

---

## 四、分阶段执行流程与子代理派工指令模板（`lead` 直接复制派工）

> **执行纪律**：每个阶段遵循 `lead 派发实现子代理 → 实现子代理自测返回 DONE → lead 派发 spec-and-quality-reviewer 双阶段审查 → 审查 APPROVED → lead 向用户展示结果并等待确认 → 用户确认后 lead 执行显式 pathspec 的 git commit` 的标准闭环。

---

### 阶段 0：`lead` 开工基线核查（`lead` 亲自执行，只读）
1. 检查工作区与前序任务残留：
   ```powershell
   git status --porcelain
   git log --oneline -3
   ```
   - **硬闸门**：若工作区存在前序任务（如字幕样式页 `styles.css` / `styles.js`）未提交的改动，**必须先停下提醒用户将该前序任务确认存档**，严禁在脏工作区上启动本单子代理。
2. 拍下本单受影响文件的开工前快照（记录 `git rev-parse HEAD`），阅读 `docs/decisions-task-list.md`、`DESIGN.md`、`AGENTS.md`。
3. 跑基线测试：
   ```powershell
   $env:PYTHONIOENCODING="utf-8"
   $env:PATH="C:\Program Files\Git\cmd;$env:PATH"
   .venv/Scripts/python.exe -m pytest tests/wb/test_jobs.py tests/wb/test_web_tristate.py -q
   ```

---

### 阶段 1：派发 `backend-implementer` + 审查子代理（后端 `target_title` 装饰与 100 条上限）

#### 4.1 `lead` 派发 `backend-implementer` 的 `SubagentContextPacket` 模板
`lead` 启动子代理 `backend-implementer`（Role: `"Backend Job Decorator"`），传入以下完整指令包：

```markdown
### 任务目标（Stage 1 · backend-implementer）
在 `video_workbench` 后端唯一读出口（`repo.py` 的 `job_get` 与 `job_list`）统一为每条任务记录装饰 `target_title`（视频/目标名称）与 `batch_total`（批量下载总集数），并将 `service.py` 中任务列表默认读取上限提升至 100，同时在 `tests/wb/test_jobs.py` 补齐单元测试。

### 独占可写文件（Allowed Write Scope）
1. `video_workbench/infra/repo.py`
2. `video_workbench/app/service.py`
3. `tests/wb/test_jobs.py`

### 严禁事项（Non-Goals & Hard Red Lines）
- 严禁修改 `video_workbench/infra/db.py`（零 schema 迁移，不改 `wb_job` 表结构）、`video_workbench/app/jobs.py` 或任何前端文件。
- 严禁对大文件使用「read 全文 + write 整写」，只准用 `edit` 局部替换；改完检查 `git diff --numstat`。
- 严禁执行 `git commit`、`git add`、`git checkout`、`git reset`。

### 实现规格
1. 在 `video_workbench/infra/repo.py` 中新增方法 `_decorate_jobs(self, rows: list[dict[str, Any]]) -> list[dict[str, Any]]`：
   - 批量收集 `rows` 中的 `project_id`（含 `row.get("project_id")`、`row.get("payload", {}).get("project_id")`、`row.get("result", {}).get("project_id")`），用一条 `SELECT id, title FROM wb_project WHERE id IN (...)` 查出 `{project_id: title}`。
   - 按 `docs/plan-task-list.md` §3.2 的 4 条分支规则计算每行的 `row["target_title"]`（以及 `download.batch` 行的 `row["batch_total"]`）：
     - `download.item`：优先 `item.title` / `payload.title` / `project_titles[pid]` / `bvid`；若 `page_count > 1` 或（`part_title` 非空且不等于主标题），拼 ` · P{page} {part_title}`（无 `part_title` 则 ` · P{page}`）。
     - `download.batch`：计算总集数 `total` 并写 `row["batch_total"] = int(total)`；`total == 1` 时取 `collection_title or title or first_title`；`total > 1` 时有 `col` 则 `f"{col}（共 {total} 集）"`，无 `col` 有 `first_title` 则 `f"{first_title} 等 {total} 集"`，否则 `f"共 {total} 集"`。
     - 关联了单视频项目且 `project_titles[pid]` 非空：取 `project_titles[pid]`。
     - 跨视频/系统任务：`summary.collection` → `f"合集：{col}"`；`merge.run` → `f"{dest_name}（{cnt} 段）"`；`model.download` → `f"模型：{name}"`；`cuda.install` / `transcribe.cuda.install` → `"CUDA 运行库"`；`dev.demo` → `"环境自检"`。
   - 在 `job_get`（若 `row` 非空则 `return self._decorate_jobs([row])[0]`）与 `job_list`（`return self._decorate_jobs(rows)`）出口调用。
2. 在 `video_workbench/app/service.py` 中：
   - `def job_list(self)`：`self.jobs.list(limit=50)` → `self.jobs.list(limit=100)`
   - `def app_bootstrap(self)`：`"jobs": self.jobs.list(limit=20)` → `"jobs": self.jobs.list(limit=100)`
3. 在 `tests/wb/test_jobs.py` 中新增测试 `test_job_target_title_decoration(service)`：
   - 覆盖关联 `project_id` 的任务（如创建测试项目后插入/提交 `transcribe` 或 `clip.export`）、单P与多P `download.item`、单集与多集 `download.batch`（断言 `target_title` 与 `batch_total == 1 / 3`）、`summary.collection`、`merge.run`、`model.download`、`dev.demo`。

### 必跑自检命令（返回时必须贴出完整命令与原始输出）
- `$env:PYTHONIOENCODING="utf-8"; .venv/Scripts/python.exe -m pytest tests/wb/test_jobs.py -q`
- `.venv/Scripts/ruff.exe check video_workbench/infra/repo.py video_workbench/app/service.py tests/wb/test_jobs.py`
- `.venv/Scripts/ruff.exe format --check --diff video_workbench/infra/repo.py video_workbench/app/service.py tests/wb/test_jobs.py`
- `git diff --numstat`
```

#### 4.2 阶段 1 审查与确认闸门
1. `backend-implementer` 返回 `DONE` 后，`lead` 派发只读子代理 `spec-and-quality-reviewer` 核对 §3.2 全部规则与 `ruff` 三数。
2. 审查通过后，`lead` **暂停并向用户汇报阶段 1 改动、测试与 ruff 原始回显**。
3. 获用户确认后，`lead` 执行提交：
   ```powershell
   git commit -m "feat(jobs): 后端统一装饰任务 target_title 与 batch_total 并提升列表上限至 100" -- docs/decisions-task-list.md docs/plan-task-list.md video_workbench/infra/repo.py video_workbench/app/service.py tests/wb/test_jobs.py
   git log --oneline -1
   ```

---

### 阶段 2：派发 `frontend-implementer` + 审查子代理（前端 8 分类 Chips、格式 B 视频名、底栏与最近下载）

#### 4.3 `lead` 派发 `frontend-implementer` 的 `SubagentContextPacket` 模板
`lead` 启动子代理 `frontend-implementer`（Role: `"Frontend Jobs UI Implementer"`），传入以下完整指令包：

```markdown
### 任务目标（Stage 2 · frontend-implementer）
完成任务中心弹窗 8 大业务分类 Chips（含「全部」共 9 个）、格式 B 任务行（`[类型标签] 视频名称`）、单集 `download.batch` 父任务隐藏、底栏状态条按需非零文案、100 条容量上限，以及「新建任务 → 最近下载」标题展示与 `mock.js` 数据对齐。

### 独占可写文件（Allowed Write Scope）
1. `video_workbench/web/index.html`
2. `video_workbench/web/js/app.js`
3. `video_workbench/web/js/pages/newtask.js`
4. `video_workbench/web/js/mock.js`
5. `video_workbench/web/css/app.css`

### 严禁事项（Non-Goals & Hard Red Lines）
- 严禁修改任何 `.py` 文件、`video_workbench/web/css/tokens.css` 或 `tests/**`。
- `app.css` 中严禁出现任何 `#RRGGBB` / `rgb()` / `rgba()` 硬编码颜色，只准用 `tokens.css` 语义变量。
- 严禁破坏 `tests/wb/test_web_tristate.py` 的两条静态扫描契约：
  1. `app.js` 代码不得出现 `"右下角"`；空态必须保留 `"还没有任务"` 字面量且其后 700 字符内必含 `"跑一个演示任务"` 与 `"onclick"`；
  2. `applyJobs` 内必须保留 `"var sameSet"` 且其后 420 字符内必含 `"showingEmpty"` 或 `"jobs.length > 0"`。
- 严禁在分类 Chips 容器上使用 `.card` 类名（确保 `.modal__body` 内 `.querySelectorAll(".card")[0]` 仍命中第一条任务行）；同一任务集合收到进度/对账更新时必须就地调 `fillJobRow` 与更新 Chip 数字角标，绝不能清空重建 `listHost`。
- 严禁执行 `git commit`、`git add`、`git checkout`、`git reset`。

### 实现规格
严格按照 `docs/plan-task-list.md` 第 3.1、3.3、3.4、3.5、3.6 节执行：
1. `index.html`：`#status-jobs-text` 初始文案改为 `无进行中任务`。
2. `app.js`：
   - 补齐 `JOB_TYPE_LABELS`（16 种任务 + 兼容别名 `transcribe.run` / `clip.candidates` / `subtitle.export` / `transcribe.cuda.install`）。
   - 定义 9 个分类 `JOB_CATEGORIES`（`all` 全部 / `download` 下载 / `transcribe` 转录 / `subtitle` 字幕 / `summary` 总结 / `clip` 切片 / `export` 导出 / `merge` 合并 / `system` 系统），更新 `WB._jobBucket(job)` 返回上述 8 类 key 之一（未知或空返 `null`）。
   - 实现 `batchTotalOf(job)` 与 `isHiddenSingleBatch(job)`（当 `download.batch` 显式集数为 1 时在任务中心与 `_countJobs` 中过滤掉）。
   - 更新 `WB._countJobs(rows)` 返回 8 类计数对象；更新 `refreshJobText` 在空闲时显示 `"无进行中任务"`，有在跑/排队任务时按 8 类顺序只拼非零项（如 `"下载 2 · 转录 1"`）。
   - 更新 `mergeJob(incoming)`，防止扁平 `job.updated` 事件把已有的 `target_title` / `batch_total` / `type` 覆盖掉。
   - 更新 `openJobsModal` / `jobRow` / `fillJobRow` / `applyJobs` / `syncJobEvent`：顶部挂载 9 个 `.lib-chips.jobs-chips` 胶囊按钮（零计数不加 `disabled`，始终可点）；任务行采用格式 B（前置 `.pill.jobs-row__type` 类型标签 + `.jobs-row__title.truncate` 显示 `target_title || label || id` 并赋 `title` 属性 + 状态 `.pill`）；上限 `.slice(0, 100)`。
3. `newtask.js`：`paintRecent()` 中行标题改为 `String(job.target_title || "").trim() || String(job.id || "")`，`title` 悬停保留 `job.id`。
4. `mock.js`：给 `JOBS` 中的 `j_demo_1`、`j_demo_2`、`j_demo_batch_1`（带 `batch_total: 3`）及各 `*_JOB` 补齐 `target_title`。
5. `app.css`：补齐 `.jobs-chips`、`.jobs-row__head`、`.jobs-row__type`、`.jobs-row__title` 样式。

### 必跑自检命令（返回时必须贴出完整命令与原始输出）
- `node -c video_workbench/web/js/app.js`
- `node -c video_workbench/web/js/pages/newtask.js`
- `node -c video_workbench/web/js/mock.js`
- `$env:PYTHONIOENCODING="utf-8"; .venv/Scripts/python.exe scripts/check_colors.py`
- `$env:PYTHONIOENCODING="utf-8"; .venv/Scripts/python.exe -m pytest tests/wb/test_web_tristate.py -q`
- `git diff --numstat`
```

#### 4.4 阶段 2 审查与确认闸门
1. `frontend-implementer` 返回 `DONE` 后，`lead` 派发 `spec-and-quality-reviewer` 逐项核查 §1.3 静态契约、§3.1–§3.6 规格与 `check_colors.py`。
2. 审查通过后，`lead` **暂停并向用户汇报阶段 2 改动与自检原始回显**。
3. 获用户确认后，`lead` 执行提交：
   ```powershell
   git commit -m "feat(web): 任务中心增加 8 大分类 Chips 与视频名展示并联动底栏和最近下载" -- video_workbench/web/index.html video_workbench/web/js/app.js video_workbench/web/js/pages/newtask.js video_workbench/web/js/mock.js video_workbench/web/css/app.css
   git log --oneline -1
   ```

---

### 阶段 3：派发 `parity-test-implementer` + 审查子代理（契约测试、牙齿验红与截图审图）

#### 4.5 `lead` 派发 `parity-test-implementer` 的 `SubagentContextPacket` 模板
`lead` 启动子代理 `parity-test-implementer`（Role: `"Frontend Parity & Screenshot Verifier"`），传入以下完整指令包：

```markdown
### 任务目标（Stage 3 · parity-test-implementer）
同步并扩充 `tests/wb/frontend_test.js` 中关于状态条 8 类分桶、计数、任务中心 9 个分类 Chips 切换、格式 B 视频名展示与「最近下载」批次标题的契约测试，更新 `scripts/shoot_wb.py` 产出任务中心双皮肤双尺寸截图，并跑通全量验证。

### 独占可写文件（Allowed Write Scope）
1. `tests/wb/frontend_test.js`
2. `scripts/shoot_wb.py`

### 严禁事项（Non-Goals & Hard Red Lines）
- **严禁修改 `video_workbench/**` 下的任何产品代码**！如果发现某条测试或截图暴露了产品代码 bug，立即停止并返回 `BLOCKED` + 失败堆栈，交由 `lead` 派回 `frontend-implementer` 或 `backend-implementer` 修复。
- 严禁删减既有测试用例（如就地更新不换节点、3 秒对账、空态按钮、焦点回退、`error_message` 显示）。
- 牙齿验红只准在 `%TEMP%` 副本或进程内临时猴补上验证，严禁改坏工作区文件。
- 严禁执行 `git commit`、`git add`、`git checkout`、`git reset`。

### 实现规格
1. 在 `tests/wb/frontend_test.js` 中：
   - 更新 `状态条：把任务行按 type 分到三格里`（约 L3222）：断言 `WB._jobBucket` 对 8 大分类（`download`、`transcribe`、`subtitle`、`summary`、`clip`、`export`、`merge`、`system`）及历史别名（`transcribe.run`、`clip.candidates`、`subtitle.export`、`transcribe.cuda.install`、`kind` 老字段）的全部映射正确。
   - 更新 `状态条：只数 running/queued...`（约 L3233）：断言 `WB._countJobs` 正确统计 8 类、单集 `download.batch`（`batch_total: 1`）被去重不计入、多集 `download.batch`（`batch_total: 3`）正常计入；验证空闲时 `#status-jobs-text` 为 `"无进行中任务"`，运行中只拼非零分类。
   - 新增用例 `任务中心：格式 B 显示前置类型标签与视频名称，9 个分类 Chips 可切换且零计数可点`：
     - 打开任务中心，验证任务行 `.jobs-row__type` 显示中文类型（如 `"单条下载"`）、`.jobs-row__title` 显示 `target_title`（如 `"02 · 注意力机制与 Transformer 推导"`），且不再含 `"· download.item"`；
     - 验证存在 9 个 `[data-job-category]` 按钮，点击 `"transcribe"` 列表只剩转录任务；点击计数为 0 的分类（如 `"merge"`）按钮未禁用、列表切换为 `"还没有任务（合并）"` 空态。
   - 新增或补充用例验证「新建任务 → 最近下载」卡片 `.nt-recent__id` 显示 `target_title`（如 `"深度学习导论（共 3 集）"`）。
2. 在 `scripts/shoot_wb.py` 中补充任务中心弹窗截图（点击 `#status-jobs` 打开任务中心，覆盖 1440×900 与 1100×720、`ark` 与 `exhibition` 两套皮肤，输出到 `build/shots/task-list/`）。

### 必跑自检命令（返回时必须贴出完整命令与原始输出）
- `$env:PYTHONIOENCODING="utf-8"; $env:PATH="C:\Program Files\Git\cmd;$env:PATH"`
- `.venv/Scripts/python.exe scripts/check_colors.py`
- `npm run test:wb`
- `.venv/Scripts/python.exe -m pytest tests/wb -q`
- `.venv/Scripts/ruff.exe check .`
- `.venv/Scripts/ruff.exe format --check --diff .`
```

#### 4.6 阶段 3 审查、`de-slop` 审图与确认闸门
1. `parity-test-implementer` 返回 `DONE` 后，`lead` 派发 `spec-and-quality-reviewer` 审查测试覆盖度、核查截图效果（对照 `DESIGN.md` 第 4 节 `de-slop` 清单）及 `ruff` 三数。
2. 审查通过后，`lead` 按 `prove-it` 格式向用户汇报「做了什么（含各子代理分工产出）/ 测试原始输出（含 ruff 三数）/ 验收截图 / 没验证到的」，**暂停等待用户确认**。
3. 获用户确认后，`lead` 执行提交：
   ```powershell
   git commit -m "test(jobs): 同步任务中心 8 分类与视频名展示的前端契约测试及截图脚本" -- tests/wb/frontend_test.js scripts/shoot_wb.py
   git log --oneline -1
   ```

---

### 阶段 4：`lead` 版本发布（仅在阶段 3 获用户明确验收确认后由 `lead` 执行）
1. `lead` 读取 `video_workbench/__init__.py` 当前 `__version__`，将 patch 号 +1（例如当前为 `0.3.5` 则升为 `0.3.6`；若前序字幕样式单已升为 `0.3.6` 则升为 `0.3.7`）。
2. 跑版本一致性测试：`pytest tests/wb/test_version_owner.py -q`。
3. 显式 pathspec 提交并打 tag、发 GitHub Release（注意本机代理 `http://127.0.0.1:8080`）：
   ```powershell
   git commit -m "chore(release): 抬版本号 -> vX.Y.Z" -- video_workbench/__init__.py
   git log --oneline -1
   $env:HTTP_PROXY="http://127.0.0.1:8080"
   $env:HTTPS_PROXY="http://127.0.0.1:8080"
   git tag -a vX.Y.Z -m "vX.Y.Z: 任务列表分类与视频名称展示"
   git push origin main --tags
   gh release create vX.Y.Z --title "vX.Y.Z 任务列表分类与视频名称展示" --notes "..."
   ```
