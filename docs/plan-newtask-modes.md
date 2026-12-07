# 新建任务「自定义处理模式（模块自由组合、先后排序、手动合并与模式保存）」· 执行计划书（交 DeepSeek 智能体团队执行）

> 版本：v1.0（2026-11-23 · 智能体团队协作版）
> 执行者：DeepSeek（由主控代理 `lead` 统筹，开启智能体团队协作 / 子代理分派模式执行；无前序对话上下文亦可直接按本文逐阶段派工执行）
> 执行顺位约束：**本计划书排在「字幕样式界面重塑」（`docs/plan-subtitle-style-ui.md`）与「任务列表优化」（`docs/plan-task-list.md`）全部执行并 commit 入库之后执行**。
> 权威决策依据：`docs/decisions-newtask-modes.md`（D0–D10，已全部逐项确认）
> 协作方法论依据：`subagent-driven-development` + `AGENTS.md`（第六、七节多成员协作纪律）
> 界面规范依据：`DESIGN.md`（纯 token、设置卡片单层平铺、无图标/emoji、双皮肤、`de-slop` 减法清单）

---

## 一、目标、架构与改动边界

### 1.1 目标
将「新建任务（`#/newtask`）」中原本写死禁用的「处理模式」下拉占位符，改造为**可自由勾选已有模块、自定义各模块先后执行顺序、支持手动合并节点、且可保存用户自定义处理模式**的完整流水线系统（D1–D10）：

1. **9 个可组合业务模块 + 1 项自动系统预检（D1、D4）**：
   - 可选模块池：`合并片段 (merge.run)`、`语音转录 (transcribe)`、`字幕优化 (subtitle.optimize)`、`字幕翻译 (subtitle.translate)`、`字幕/视频导出 (video.export)`、`内容总结 (summary.run)`、`生成发布草稿 (publish.note)`、`合集总览 (summary.collection)`、`切片候选生成 (clip.analyze)`、`主体检测 (clip.focus)`。
   - 自动系统预检：当模式包含 `语音转录` 且本地尚未下载当前配置的 Whisper 模型时，自动前置插入 `model.download` 任务，下载完成后无缝衔接 `transcribe`。
   - 切片单步衍生（`clip.copy` / `clip.export` / `clip.deliver`）需人工在切片台挑候选，不做自动执行。
2. **硬前置依赖守卫 + 同层自由排序（D2、D9）**：
   - 硬前置依赖偏序：
     - `语音转录 (transcribe)` ≺ `{字幕优化, 字幕翻译, 字幕/视频导出, 内容总结}`；
     - `内容总结 (summary.run)` ≺ `{切片候选生成 (clip.analyze), 生成发布草稿 (publish.note), 合集总览 (summary.collection)}`（**特别规则：切片候选生成也硬依赖内容总结**）；
     - `主体检测 (clip.focus)` 仅依赖源视频，可排在获取源视频后的任意位置；
     - `合并片段 (merge.run)` 作为手动模块可排在第 1 步，也可插在任意模块之间（合并产出的新成片自动登记为 `wb_project`，作为其后所有模块的唯一执行依据）。
   - 在满足上述硬前置依赖的前提下，用户可自由调整各模块先后顺序（如控制谁先出结果、或先优化/翻译字幕再跑总结/导出）。
3. **草稿型模块自动落盘 + 总结大纲喂入切片候选（D3、D9）**：
   - 流水线内 `字幕优化` 跑完自动调用 `subtitle_optimize_apply` 落库并保留 `transcript.prev.json` 快照；`字幕翻译` 跑完自动调用 `subtitle_translation_apply` 写出 `.srt` / `.ass`。
   - `切片候选生成 (clip.analyze)` 运行时自动读取该项目最新 `wb_summary`（`one_line` 一句话主旨、`key_points` 核心论点、`timeline` 时间线章节），格式化为 `summary_context` 注入 `clipper.generate` 的提示词中。
4. **「合并片段」全程作为手动模块（Manual Checkpoint，D8）**：
   - 无论 `合并片段 (merge.run)` 放在第 1 步还是插在流程中间，到达该步时**不做盲目自动合并**，而是由用户在新建任务页的【待合并片段清单 / 待手动合并确认】卡片中导入/确认待合成片段与先后顺序（支持本地多片段导入，也支持 B站在线链接多集下载后预填进清单），用户手动点击确认合并后才跑 `merge.run`；合并完成后的 `.mp4` 自动调用 `import_videos` 立项为正式 `wb_project`，并以此合并后的新项目为依据自动继续执行排在 `合并片段` 后面的模块。
5. **5 个内置预设 + 用户自定义模式增删改（落盘 `workbench.json`）+ 选本地文件联动（D5、D7、D10）**：
   - 内置 5 个预设模式（`仅下载 / 导入`、`转录与总结`、`精修字幕与总结`、`总结与切片候选`、`合并片段并全套处理`）。
   - 用户可在新建任务页卡片内展开**模块编排面板**（形态 A），勾选/移除模块、上下移动顺序、配置 5 个模块的关键产出形态参数，支持「保存修改 / 另存为新模式 / 重命名 / 删除自定义模式」，持久化于 `WorkbenchConfig.app`（`workbench.json`，零数据库 schema 迁移）。
   - 在新建任务页点击「选本地文件」导入视频后，同样按当前选中的「处理模式」自动执行后续模块流水线。

### 1.2 改动范围围栏（Scope Fence）与子代理所有权映射

**允许改动/新建清单（每个文件有且仅有 1 个写入责任人，严禁跨界写）**：

| 文件 | 动作 | 唯一写入所有者（Owner） | 职责 |
|---|---|---|---|
| `video_workbench/core/task_modes.py` | **新建** | 子代理 `backend-pipeline-implementer` | 9 大模块规格表、5 个内置预设、前置依赖偏序校验与自动补齐、按依赖精准阻断图、手动合并暂停门禁与流水线编排器 `PipelineCoordinator` |
| `video_workbench/config.py` | 修改 | 子代理 `backend-pipeline-implementer` | `AppSectionConfig` 新增 `active_task_mode: str = "transcribe_summary"` 与 `task_modes: list[dict[str, Any]] = field(default_factory=list)`，落盘 `workbench.json` |
| `video_workbench/core/clipper.py` | 修改 | 子代理 `backend-pipeline-implementer` | `generate()` 新增可选参数 `summary_context: str = ""`，非空时将总结主旨/要点/时间线拼入切片候选 Prompt |
| `video_workbench/app/service.py` | 修改 | 子代理 `backend-pipeline-implementer` | ① `_analyze_job` 读取最新总结构造 `summary_context` 传给 `clipper.generate`；② 注册 `task_mode.*` RPC（`list/save/delete/select/pending_merges/confirm_merge/cancel_merge`）；③ 扩展 `download.start` 与 `import.local` 接收 `mode_id` / `steps` 触发流水线 |
| `tests/wb/test_task_modes.py` | **新建** | 子代理 `backend-pipeline-implementer` | 覆盖内置/自定义模式持久化、依赖偏序校验与自动补齐、总结注入切片 Prompt、优化/翻译自动 apply、策略 1 精准阻断、手动合并（第 1 步本地/B站多集 + 流程中间）立项接力全链路测试 |
| `video_workbench/web/js/pages/newtask.js` | 修改 | 子代理 `frontend-newtask-implementer` | 处理模式下拉与步骤链预览、卡片内平铺展开的模块编排面板（形态 A）、待合并片段清单/待手动合并确认卡片、选本地文件联动当前处理模式（同时保留 `plan-task-list.md` 已落地的「最近下载」`target_title` 展示） |
| `video_workbench/web/js/mock.js` | 修改 | 子代理 `frontend-newtask-implementer` | 补齐 `task_mode.*` 全部 RPC 的 mock 状态机与 `download.start` / `import.local` 流水线回执（保留 `plan-task-list.md` 已落地的 `JOBS` `target_title`） |
| `video_workbench/web/css/app.css` | 修改 | 子代理 `frontend-newtask-implementer` | 补齐 `.nt-mode__*`（编排面板、有序步骤卡、可添加模块栏）与 `.nt-merge__*`（待合并片段清单）纯 token 样式 |
| `tests/wb/frontend_test.js` | 修改 | 子代理 `parity-test-implementer` | 新增新建任务页自定义处理模式切换、展开编排、添加自动补齐前置依赖（含切片候选补总结+转录）、上下移依赖守卫、另存为/删除、手动合并清单与本地导入联动的契约测试 |
| `scripts/shoot_wb.py` | 修改 | 子代理 `parity-test-implementer` | 新增新建任务页「模式编排展开态」与「待合并片段清单态」在 1440×900 / 1100×720 × `ark` / `exhibition` 下的截图场景 |
| `video_workbench/__init__.py` | 阶段 4 抬版本 | 主控 `lead` | 仅在阶段 3 获用户验收确认后，将当前版本号 patch + 1 |

**严禁改动清单（所有智能体共守的硬红线）**：
- `video_workbench/infra/db.py`（**零数据库 schema 迁移**：严禁改表结构或加新表）。
- `video_workbench/app/jobs.py`（不改动底层线程池与信号量调度器；流水线通过 `PipelineCoordinator` 监听/等待或链式提交现有标准任务）。
- `video_workbench/web/css/tokens.css`（严禁新增颜色变量，严禁在 CSS 中写 `#RRGGBB` / `rgb()` / `rgba()`）。
- `bili_scribe/` 与全部字节锁定路径（`resources/prompts/*.txt`、`core/summary/roles.py`、`core/summary/summarizer.py`、`infra/notecache.py`）。

### 1.3 必须遵守的既有测试与前序单兼容性契约
1. **与前序单 `plan-task-list.md` 的兼容契约**：
   - `newtask.js` 的 `paintRecent()` 中已将行标题改为 `String(job.target_title || "").trim() || String(job.id || "")`，`frontend-newtask-implementer` 修改 `newtask.js` 时**严禁回退 `paintRecent()` 与 `retryWith()`（BBDown 重试）的任何逻辑**。
   - 流水线派发的每个步骤任务**必须使用现有的 16 种标准 `job.type`**（`merge.run`、`model.download`、`transcribe`、`subtitle.optimize`、`subtitle.translate`、`video.export`、`summary.run`、`summary.collection`、`clip.analyze`、`clip.focus`），从而让 `repo.py` 的 `_decorate_jobs` 自动为每步任务附上 `target_title`，并在任务中心的 8 大分类 Chips 与底栏状态条中实时准确计数。
2. **与 `tests/wb/test_config_shared.py` 的兼容契约**：
   - `config.yaml` 只允许包含 `BILI_SECTIONS = {"server", "llm", "collect", "publish", "storage", "ui"}`。新增的 `active_task_mode` 与 `task_modes` 必须放在 `AppSectionConfig`（`cfg.app` 段），这样 `cfg.save()` 时自动只写进 `workbench.json` sidecar，**绝不污染 `config.yaml`**。
3. **与 `tests/wb/test_clip_service.py` 的兼容契约**：
   - `test_clip_service.py:97 test_clip_analyze_writes_candidates` 在测试夹具中仅插入了 `wb_transcript` 而未插入 `wb_summary`，直接调用了 `clip.analyze`。
   - 因此：
     - 在**处理模式编排校验与流水线执行器（`task_modes.py`）**中，`clip.analyze` **强制要求** `summary.run` 作为前置步骤，且当 `summary.run` 失败或未产出总结时，流水线**硬性阻断** `clip.analyze`（或传 `require_summary=True`）；
     - 在 `_analyze_job` 中，读取 `latest = self.repo.summary_latest(project_id)`：若 `payload.get("require_summary")` 为真且 `not latest`，抛 `WBError("CONFLICT", "这个项目还没有总结，先生成内容总结再挑切片")`；若 `latest` 存在（无论来自流水线还是单页调用），都将 `latest["content"]` 格式化为 `summary_context` 传入 `clipper.generate(..., summary_context=summary_context)`！这样既实现了 D9 的流程硬依赖 + 总结大纲真注入，又保持 `test_clip_service.py` 旧单测 100% 绿。

### 1.4 TDD Route
- `mode`: `auto` → `decision`: `light`
- 理由：零 DB schema 迁移，核心模块偏序依赖校验、失败级联阻断、总结注入切片、手动合并暂停与恢复逻辑集中在纯 Python 模块 `core/task_modes.py`，由新建的 `tests/wb/test_task_modes.py`、`tests/wb/frontend_test.js` 与多尺寸真浏览器截图全覆盖。

---

## 二、智能体团队协作架构与子代理分工规范

> **硬性执行要求**：DeepSeek 主控代理（`lead`）**必须**启用智能体团队协作（Agent Team / Subagents），将编码、测试与审查拆派给下述 4 个专职子代理角色，**严禁 `lead` 单线程包办所有代码读写**。

### 2.1 团队角色编制与职责矩阵

| 角色代号 | 角色定位 | 独占可写文件（Write Scope） | 禁区（Hard Non-Goals） | 交付物与停止条件（Stop Condition） |
|---|---|---|---|---|
| **`lead`**（主代理） | 团队协调者 & 唯一 Git/用户接口 Owner | 仅阶段 4 的 `video_workbench/__init__.py` | 阶段 1–3 不直接手改业务/测试代码；不跳过审查或用户确认闸门 | 阶段 0 核查前序单入库基线 → 派发子代理 → 派发审查子代理 → 向用户汇报并等待确认 → 显式 `-- <paths>` 提交 Git → 阶段 4 抬版本发 Release |
| **`backend-pipeline-implementer`** | 后端模式配置、依赖校验、总结喂切片与流水线编排子代理（阶段 1） | `video_workbench/core/task_modes.py`（新建）<br>`video_workbench/config.py`<br>`video_workbench/core/clipper.py`<br>`video_workbench/app/service.py`<br>`tests/wb/test_task_modes.py`（新建） | 严禁碰 `db.py`、`jobs.py`、`repo.py` 或任何前端文件；**严禁执行 `git commit / checkout / reset`** | 完成 §3.1–§3.5 全部后端实现与 `test_task_modes.py`；跑通 `test_task_modes.py`、`test_config_shared.py`、`test_clip_service.py` 全绿；`ruff check` 与 `ruff format --check --diff` 0 报错 |
| **`frontend-newtask-implementer`** | 前端新建任务页模式编排器与待合并清单子代理（阶段 2） | `video_workbench/web/js/pages/newtask.js`<br>`video_workbench/web/js/mock.js`<br>`video_workbench/web/css/app.css` | 严禁碰任何 `.py` 文件、严禁碰 `app.js` / `index.html` / `tokens.css` / `tests/**`；严禁破坏 `newtask.js` 既有「最近下载」逻辑；**严禁 `git commit`** | 完成 §3.6–§3.8 全部前端与 mock/CSS 改动；`node -c` 0 错；`check_colors.py` 全绿；`pytest tests/wb/test_web_tristate.py` 全绿 |
| **`parity-test-implementer`** | 前端契约测试、牙齿验红与视觉截图子代理（阶段 3） | `tests/wb/frontend_test.js`<br>`scripts/shoot_wb.py` | **严禁修改 `video_workbench/**` 下任何产品代码**（若发现产品 bug 报 `BLOCKED` 交 `lead` 派回实现子代理）；牙齿只准在 `%TEMP%` 副本做；**严禁 `git commit`** | 完成 `frontend_test.js` 新增用例；在 `%TEMP%` 验红证明新判据有牙；更新并跑通 `shoot_wb.py` 产出双皮肤双尺寸截图；`npm run test:wb` 与 `pytest tests/wb` 全绿 |
| **`spec-and-quality-reviewer`** | 独立规格合规与代码质量审查子代理（阶段 1/2/3 各调一次） | **无（纯只读 Read-Only）** | 严禁修改任何文件、严禁运行写盘命令 | 对当前阶段 `git diff` 与测试回显依次执行：① **Spec Compliance 审查**（对照 D0–D10 与第 3 节逐项勾稽）；② **Code Quality & De-Slop 审查**（对照 `AGENTS.md` 与 `DESIGN.md`）。全部通过才签发 `APPROVED` |

### 2.2 团队协作五条铁律
1. **Git 写操作唯一 Owner 为 `lead`**：子代理严禁执行 `git commit`、`git reset`、`git checkout`、`git restore`。新建文件（`video_workbench/core/task_modes.py`、`tests/wb/test_task_modes.py`）落地后由 `lead` 立即 `git add`（只 add 不 commit，防未跟踪文件丢失），获用户确认后用 `git commit -m "消息" -- <显式 pathspec>` 提交并 `git log --oneline -1` 现读。
2. **自包含指令投递（`SubagentContextPacket`）**：子代理无主会话记忆，`lead` 派工时必须把本文第四节对应阶段的完整指令包原样投递给子代理。
3. **双阶段审查闭环**：每阶段实现子代理报 `DONE` 后，必调 `spec-and-quality-reviewer` 审查通过后才向用户汇报。
4. **大文件局部编辑纪律**：改 `config.py`、`clipper.py`、`service.py`、`newtask.js`、`mock.js`、`app.css`、`frontend_test.js` 时，**严禁「read 全文 + write 整写」**，只准用 `edit` 局部替换，改完必核 `git diff --numstat`。
5. **新建测试登记与牙齿隔离**：牙齿（故意改坏验红）只准在 `%TEMP%` 临时副本中运行，工作区零覆盖回写。

---

## 三、后端与前端详细技术规格

### 3.1 9 大可组合模块规格与前置依赖偏序表（`video_workbench/core/task_modes.py`）

在 `video_workbench/core/task_modes.py` 中定义唯一权威常量 `MODULE_SPECS` 与 `MODULE_ORDER`：

| 模块 Key (`module`) | 中文名称 (`label`) | 硬前置依赖 (`requires`) | 手动/自动性质 | 可选行内参数 (`param_schema`) 与默认值 |
|---|---|---|---|---|
| `merge.run` | `合并片段` | `()`（无硬前置，可放第 1 步或中间；到达时暂停等用户手动确认片段清单，合并产出的新项目作为后续步骤依据） | **手动模块** (`manual: True`) | `mode`: `"quick"`（快速拼接，失败自动转精确 [默认]） \| `"precise"`（直接精确重编码） |
| `transcribe` | `语音转录` | `()`（依赖源视频；若缺 Whisper 模型自动前置跑 `model.download`） | 自动模块 | 无（继承设置页转录配置） |
| `subtitle.optimize` | `字幕优化` | `("transcribe",)` | 自动模块（跑完自动 `apply` 落库并留快照） | 无（继承设置页字幕模型） |
| `subtitle.translate` | `字幕翻译` | `("transcribe",)` | 自动模块（跑完自动 `apply` 写 `.srt`/`.ass`） | `target`: `""`（跟随设置默认 [默认]） \| `"zh"`（中文） \| `"en"`（英文） \| `"ja"`（日文） |
| `video.export` | `字幕/视频导出` | `("transcribe",)` | 自动模块 | `export_mode`: `"hard"`（烧录硬字幕视频 [默认]） \| `"soft"`（封装软字幕视频） \| `"subtitles_only"`（仅导出 SRT+ASS 字幕文件） |
| `summary.run` | `内容总结` | `("transcribe",)` | 自动模块 | `role`: `""`（跟随设置默认角色 [默认]） \| 任意有效总结角色 key（如 `"wengao"`） |
| `publish.note` | `生成发布草稿` | `("transcribe", "summary.run")` | 自动模块（只建本地草稿，不发布） | 无 |
| `summary.collection` | `合集总览` | `("transcribe", "summary.run")` | 自动模块（批次 ≥2 集全部总结完后收尾触发；单集跳过） | 无 |
| `clip.analyze` | `切片候选生成` | `("transcribe", "summary.run")`（**硬依赖内容总结**） | 自动模块（自动把最新总结大纲注入切片 Prompt） | `kinds`: `"all"`（高光+分段 [默认]） \| `"highlight"`（仅高光短切片） \| `"segment"`（仅长文分段） |
| `clip.focus` | `主体检测` | `()`（仅依赖源视频） | 自动模块 | 无（继承设置页 `follow_enhance`） |

#### 前置依赖校验与自动补齐规则（`validate_steps` & `ensure_prerequisites`）
1. **不可重复添加同一模块**：一个处理模式的 `steps` 中每个 `module` 最多出现 1 次。
2. **`merge.run`（合并片段）分段作用域规则**：
   - 若 `merge.run` 出现在位置 `idx`，它将合并前序产出的片段（或第 1 步导入/下载的片段）并立项为一个**全新的合并后项目 `merged_project_id`**；
   - 因此，若在 `merge.run` **之后**排了依赖字幕的模块（如 `summary.run`、`clip.analyze`、`video.export`），则 `transcribe` **必须出现在 `merge.run` 之后、这些模块之前**（因为合并后的新长视频需要属于它自己的完整时间轴字幕！）。
   - 最常见也最推荐的位置是把 `merge.run` 放在第 1 步（索引 0）；若用户在编排器里点选添加 `+ 合并片段`，默认插入到第 1 步（索引 0），用户仍可通过 `下移` 将其移到中间，移动时实时检查后续步骤是否满足依赖。
3. **硬前置依赖偏序校验 `validate_steps(steps)`**：
   - 遍历 `steps`（以最后一个 `merge.run` 为界划分作用域，或全局跟踪当前已完成的产物集合 `done_modules`）：
     - 当遇到 `merge.run` 时，重置当前项目的 `done_modules = {"merge.run"}`（因为合并产出了全新的源视频项目，旧分段的字幕/总结不能直接当新长视频的字幕/总结）；
     - 对每个 `step.module`，检查 `MODULE_SPECS[module]["requires"]` 中的每个前置模块 `req` 是否已在当前 `done_modules` 中：
       - 若缺失 `req`，返回校验错误：`f"「{label}」需要先执行「{req_label}」（且排在它前面）"`。
     - 将 `step.module` 加入 `done_modules`。
4. **添加模块时的自动前置补齐 `ensure_prerequisites(steps, new_module)`**：
   - 当用户在前端或接口向 `steps` 添加 `new_module`（例如直接点 `+ 切片候选生成`）时：
   - 按拓扑顺序检查其 `requires`（如 `("transcribe", "summary.run")`）：凡当前作用域（最后一个 `merge.run` 之后）尚未包含的前置模块，**自动按依赖顺序先插入列表**，再插入 `new_module`，并返回 `{"steps": ..., "auto_added": ["transcribe", "summary.run"]}` 供前端 toast 提示 `"已自动补齐前置模块：语音转录 → 内容总结"`。

### 3.2 5 个开箱内置预设模式与 `workbench.json` 持久化（D7、D10）

1. **`BUILTIN_TASK_MODES`（5 个内置模式，`builtin: True`，不可删除/不可直接改写原 ID，修改后引导「另存为」自定义模式）**：
   ```python
   BUILTIN_TASK_MODES: list[dict[str, Any]] = [
       {
           "id": "download_only",
           "name": "仅下载 / 导入",
           "builtin": True,
           "steps": [],
       },
       {
           "id": "transcribe_summary",
           "name": "转录与总结",
           "builtin": True,
           "steps": [
               {"module": "transcribe", "params": {}},
               {"module": "summary.run", "params": {"role": ""}},
           ],
       },
       {
           "id": "refine_sub_summary",
           "name": "精修字幕与总结",
           "builtin": True,
           "steps": [
               {"module": "transcribe", "params": {}},
               {"module": "subtitle.optimize", "params": {}},
               {"module": "summary.run", "params": {"role": ""}},
               {"module": "publish.note", "params": {}},
           ],
       },
       {
           "id": "summary_clips",
           "name": "总结与切片候选",
           "builtin": True,
           "steps": [
               {"module": "transcribe", "params": {}},
               {"module": "summary.run", "params": {"role": ""}},
               {"module": "clip.analyze", "params": {"kinds": "all"}},
           ],
       },
       {
           "id": "merge_full",
           "name": "合并片段并全套处理",
           "builtin": True,
           "steps": [
               {"module": "merge.run", "params": {"mode": "quick"}},
               {"module": "transcribe", "params": {}},
               {"module": "summary.run", "params": {"role": ""}},
               {"module": "clip.analyze", "params": {"kinds": "all"}},
           ],
       },
   ]
   DEFAULT_TASK_MODE_ID = "transcribe_summary"
   ```
2. **`video_workbench/config.py` 扩展（落在 `AppSectionConfig`，零 YAML 污染）**：
   - 在 `AppSectionConfig` 中新增两个字段：
     ```python
     active_task_mode: str = "transcribe_summary"
     task_modes: list[dict[str, Any]] = field(default_factory=list)
     ```
   - `config.py` 的 `_fill()` 对 `list[dict[str, Any]]` 已天然支持保留原列表；在 `validate(cfg)` 中调用 `task_modes_mod.validate_config_modes(cfg.app.task_modes)` 校验自定义模式结构合法。
3. **模式管理 RPC 接口（注册在 `WorkbenchService._register_rpc`）**：
   - `task_mode.list`（无参）：返回
     ```json
     {
       "modes": [ ...5个内置模式 + 用户自定义模式（builtin: false）... ],
       "active_id": "transcribe_summary",
       "modules": [ ...9个可组合模块的元信息 MODULE_SPECS 列表... ],
       "roles": [ ...来自 summarizer.roles_view() 的可用总结角色简表... ]
     }
     ```
   - `task_mode.select`（`{"id": str}`）：切换 `self.cfg.app.active_task_mode = id` 并 `self.cfg.save()`，返回最新 `task_mode.list()` 载荷。
   - `task_mode.save`（`{"id": str = "", "name": str, "steps": list[dict]}`）：
     - 校验 `name` 非空，调用 `validate_steps(steps)`（若违反硬前置依赖，抛 `WBError("VALIDATION", reason)`）。
     - 若传入的 `id` 命中 `BUILTIN_TASK_MODES`，抛 `WBError("CONFLICT", "内置处理模式不可直接覆盖，请点「另存为新模式」")`。
     - 若 `id` 为空或不存在于 `cfg.app.task_modes`，生成新 ID（`new_id("tm")`），重名自动去重（如同名追加 ` 2`、` 3`）；若 `id` 已存在则原地更新该自定义模式。
     - 将 `self.cfg.app.active_task_mode` 设为保存后的模式 `id`，调用 `self.cfg.save()` 落盘 `workbench.json`，返回 `{"mode": saved_mode, **self.task_mode_list()}`。
   - `task_mode.delete`（`{"id": str}`）：
     - 若命中内置模式，抛 `WBError("CONFLICT", "内置处理模式不能删除")`。
     - 从 `cfg.app.task_modes` 移除该模式；若 `active_task_mode == id`，回退为 `"transcribe_summary"`；调用 `self.cfg.save()` 并返回 `{"deleted": id, **self.task_mode_list()}`。

### 3.3 「切片候选依赖内容总结」的数据层注入规格（D9 选项 A）

1. **`video_workbench/core/clipper.py`**：
   - 定义辅助函数 `format_summary_context(summary_content: dict[str, Any] | None) -> str`：
     - 若 `not isinstance(summary_content, dict)` 或内容为空，返回 `""`。
     - 提取 `one_line = str(summary_content.get("one_line") or "").strip()`；
     - 提取 `key_points = [str(x).strip() for x in (summary_content.get("key_points") or []) if str(x).strip()][:8]`；
     - 提取 `timeline = [item for item in (summary_content.get("timeline") or []) if isinstance(item, dict)][:12]`；
     - 若三者皆空返回 `""`；否则拼装成结构化上下文块：
       ```text
       【全片内容总结大纲（请紧扣以下核心主旨与章节挑选切片）】
       - 一句话主旨：{one_line}
       - 核心要点：
         1. ...
       - 章节时间线：
         - [{timestamp}] {title}: {summary}
       ```
   - 在 `clipper.generate(...)` 签名中新增关键字参数 `summary_context: str = ""`：
     - 当 `str(summary_context or "").strip()` 非空时，在构造 `prompt` 时将该总结大纲块附加到 `prompt` 末尾（`prompt = f"{prompt}\n\n{summary_context.strip()}"`），并在返回的 `notes` 中记录 `"已结合内容总结大纲挑选候选"`。
2. **`video_workbench/app/service.py` 的 `_analyze_job`**：
   - 在 `_analyze_job(self, ctx: JobContext, payload: dict[str, Any])` 中：
     - 查询 `latest_summary = self.repo.summary_latest(project_id)`；
     - 若 `payload.get("require_summary")` 为真且 `not latest_summary`：
       `raise WBError("CONFLICT", "这个项目还没有内容总结，先完成内容总结再生成切片候选")`
     - 计算 `summary_context = clipper.format_summary_context((latest_summary or {}).get("content"))`；
     - 若 `summary_context` 非空，`ctx.log("已加载最新内容总结大纲作为切片挑选依据")`；
     - 将 `summary_context=summary_context` 传入 `clipper.generate(...)`。

### 3.4 流水线编排器、按依赖精准阻断（策略 1）与草稿自动落盘规格（D3、D4、D6）

在 `video_workbench/core/task_modes.py` 中实现 `PipelineCoordinator`（挂载于 `WorkbenchService.pipelines`）：

1. **单项目步骤顺序执行与真实子任务派发（`_run_project_steps(project_id, steps)`）**：
   - 维护该项目在本条流水线中的状态集合：
     - `has_source = True`
     - `has_transcript = bool(service.repo.transcript_get(project_id))`
     - `has_summary = bool(service.repo.summary_latest(project_id))`
     - `translated_lang = ""`
     - `last_video_path = service._source_file_or_empty(project_id)`
   - 按用户设定的 `steps` 顺序逐个执行每个 `step = {"module": mod, "params": params}`：
     - **前置依赖检查（策略 1：按依赖精准阻断，无依赖步骤继续）**：
       - 若 `mod in ("subtitle.optimize", "subtitle.translate", "video.export", "summary.run")` 且 `not has_transcript`：
         记日志并跳过该步（`skipped.append({"module": mod, "reason": "前置语音转录未完成，已跳过"})`），继续检查下一步（例如后面的 `clip.focus` 仍可跑）！
       - 若 `mod in ("clip.analyze", "publish.note", "summary.collection")` 且 `not has_summary`：
         记日志并**精准阻断跳过**该步（`skipped.append({"module": mod, "reason": "前置内容总结未完成，已跳过"})`），继续检查下一步！
     - **各模块执行与自动收尾动作**：
       - **`transcribe`**：
         1. **系统预检（D4.4）**：检查 `models_mod.is_downloaded(service.cfg.models_root, target_model)`；若未下载，先提交并等待 `model.download` 任务成功（若模型下载失败则 `has_transcript = False` 并进入下一轮阻断判断）；
         2. 调用 `service.transcribe_start(project_ids=[project_id])` 提交 `transcribe` 任务并等待该 `job_id` 进入终态（`succeeded / failed / canceled`）；
         3. 若 `succeeded`：`has_transcript = True`；否则 `has_transcript = False`。
       - **`subtitle.optimize`（D3 自动 apply + 失败降级不阻断）**：
         1. 调用 `service.subtitle_optimize(project_id=project_id)` 提交 `subtitle.optimize` 任务并等待终态；
         2. 若 `succeeded`：读取 `job["result"]["changes"]`，**自动调用 `service.subtitle_optimize_apply(project_id=project_id, changes=changes)`** 将优化后的字幕落库并写 `transcript.prev.json` 快照；
         3. 若 `failed`：仅记日志，**不把 `has_transcript` 置 False**（下游 `summary.run` / `video.export` 降级沿用原始转录字幕继续执行！）。
       - **`subtitle.translate`（D3 自动 apply + 失败降级不阻断）**：
         1. 取 `target = params.get("target") or service.cfg.subtitle.translate.target or "auto"`；
         2. 调用 `service.subtitle_translate(project_id=project_id, target=target)` 提交 `subtitle.translate` 任务并等待终态；
         3. 若 `succeeded`：取实际翻译语言 `resolved_target = job["result"]["target"]`，**自动调用 `service.subtitle_translation_apply(project_id=project_id, target=resolved_target)`** 写出 `subtitle.{lang}.srt` 与 `subtitle.bilingual.ass`，并记 `translated_lang = resolved_target`；
         4. 若 `failed`：记日志，`translated_lang = ""`（下游 `video.export` 自动退回导出原文单语）。
       - **`video.export`**：
         1. 取 `export_mode = params.get("export_mode") or "hard"`；
         2. 若 `export_mode == "subtitles_only"`：调用 `service.subtitle_export(project_id=project_id, formats=["srt", "ass"], mode="none", language=translated_lang)`（同步写文件即完成）；
         3. 若 `export_mode in ("soft", "hard")`：调用 `service.subtitle_export(project_id=project_id, formats=["srt", "ass"], mode=export_mode, language=translated_lang)` 提交 `video.export` 任务并等待终态；若成功，更新 `last_video_path = job["result"]["output"]`。
       - **`summary.run`**：
         1. 取 `role = params.get("role") or ""`；
         2. 调用 `service.summary_start(project_id=project_id, role=role)` 提交 `summary.run` 任务并等待终态；
         3. 若 `succeeded`：`has_summary = True`；否则 `has_summary = False`（将精准阻断后续的 `clip.analyze`、`publish.note`、`summary.collection`）。
       - **`publish.note`**：
         1. 直接调用 `service.publish_note(project_id=project_id)` 自动生成/更新本地 B站笔记草稿（不调 `publish_publish`）。
       - **`clip.analyze`（D9 硬依赖总结 + 注入总结大纲）**：
         1. 提交 `clip.analyze` 任务（payload 带 `"require_summary": True` 及 `kinds` 参数转换：`all -> ["highlight", "segment"]`，`highlight -> ["highlight"]`，`segment -> ["segment"]`）并等待终态。
       - **`clip.focus`**：
         1. 调用 `service.clip_focus_analyze(project_id=project_id)` 提交 `clip.focus` 任务并等待终态。
2. **跨集收尾模块 `summary.collection`（D4.3）**：
   - 当本次任务包含多个项目（`len(project_ids) >= 2`）且 `steps` 中包含 `summary.collection` 时：
   - 等本批次所有单集项目的单集步骤跑完后，统计成功完成 `summary.run` 的项目；
   - 若成功总结的项目数 `>= 2`：确保这些项目共享同一个 `collection_title`（若原本 `collection_title` 为空，则用本次批次标题或首集标题赋予统一 `collection_title`），自动调用 `service.summary_collection_overview(collection=collection_title)` 提交 `summary.collection` 任务；
   - 若本次任务只有 1 个项目（或成功总结的项目 `< 2`），自动记日志跳过 `summary.collection`，不报错。

### 3.5 「合并片段（`merge.run`）」手动模块机制（第 1 步与流程中间统一模型，D8）

「合并片段（`merge.run`）」被定义为**手动模块（Manual Checkpoint）**。无论它排在处理模式的第 1 步（索引 0），还是插在其它步骤中间（索引 `k > 0`），其工作机制如下：

1. **拆分流水线为「合并前段 `pre_steps`」+「手动合并门禁 `merge_step`」+「合并后段 `post_steps`」**：
   - 对任意包含 `merge.run`（位于索引 `k`）的 `steps`：
     - `pre_steps = steps[:k]`
     - `merge_step = steps[k]`（含 `params.mode`，默认 `"quick"`）
     - `post_steps = steps[k+1:]`
2. **场景 A：`merge.run` 在第 1 步（`k == 0`，即 `pre_steps == []`）且用户在新建任务页用「待合并片段清单」直接选好本地/素材库片段点「开始合并并执行后续任务」**：
   - 用户已经在新建任务页的【待合并片段清单】中亲自导入/排好了 `paths`（`len(paths) >= 2`）并点击确认按钮——**这次点击本身就是手动确认**！
   - 前端直接调用 RPC `task_mode.confirm_merge`（传入 `paths`、`mode`、`title`、`post_steps`）：
     1. 后端调用 `service.merge_start(paths=paths, mode=merge_mode, out_name=title)` 启动 `merge.run` 任务；
     2. 后台编排线程等待该 `merge.run` 任务 `succeeded`，拿到合并后的成片路径 `merged_path = job["result"]["path"]`；
     3. **自动立项（关键衔接点）**：调用 `import_videos([merged_path], media_root=service.cfg.media_root, repo=service.repo, prober=service._probe, thumbs=service._thumb, make_thumbs=True)` 将合并后的成片正式注册为素材库里的 1 个新项目 `merged_project`（若用户指定了 `title`，更新 `repo.project_update(merged_project_id, title=title)`）；
     4. 紧接着以这个**合并后的新项目 `merged_project_id`** 为唯一依据，自动依次执行 `post_steps`（如 `语音转录 → 内容总结 → 切片候选生成`）！
3. **场景 B：`merge.run` 在第 1 步但输入是「B站在线链接多集下载」，或 `merge.run` 插在流程中间（`k > 0`）**：
   - 第一阶段：先执行下载（如果是 B站链接）以及每个项目的 `pre_steps`（即排在 `merge.run` 前面的模块，例如先跑 `语音转录 → 视频导出`）。
   - 第二阶段（进入 **手动待合并暂停态 `waiting_merge`**）：
     - 当 `pre_steps` 全部跑完、到达 `merge.run` 时，因为 `merge.run` 是**手动模块（不做自动执行）**，流水线暂停，在 `PipelineCoordinator` 中创建一条挂起的手动合并会话 `pending_merge`：
       ```json
       {
         "id": "pm_xxxx",
         "title": "批次标题 - 合并",
         "mode": "quick",
         "segments": [
           {"path": "C:/.../P1.mp4", "name": "P1.mp4", "project_id": "pj_1"},
           {"path": "C:/.../P2.mp4", "name": "P2.mp4", "project_id": "pj_2"}
         ],
         "post_steps": [ {"module": "transcribe", ...}, ... ],
         "created_at": "..."
       }
       ```
       *注：预填进 `segments` 的文件取各项目在 `pre_steps` 结束时的最新视频文件（若 `pre_steps` 跑过 `video.export` 硬/软字幕视频导出，则取导出后的成片路径；否则取下载/导入的源视频 `source` 路径）。*
     - 后端发出事件 `task_mode.waiting_merge` 与全局 Toast 提醒：`"前序步骤已完成，请在「新建任务」页确认待合并片段顺序并启动合并"`。
   - 第三阶段（用户在「新建任务」页手动操作并确认）：
     - 用户在「新建任务」页看到【待手动合并确认】卡片（已预填上述 `segments`），可以：
       - 点击 `添加本地片段`（`fs.pick`）或 `从素材库添加` 继续往里加需要合成的片段；
       - 对片段做 `上移 / 下移 / 移除` 排序，修改合并后标题或切换 `快速拼接 / 精确重编码`；
       - 点击 **「开始合并并执行后续任务」**（调用 `task_mode.confirm_merge`）→ 后端跑 `merge.run` → 合并成片自动通过 `import_videos` 立项为新 `wb_project` → 自动在该合并后项目上跑完 `post_steps`！

### 3.6 前端「新建任务」页处理模式编排器与待合并清单规格（`newtask.js`，D8、D10）

严格遵循 `DESIGN.md`（设置卡片规范、纯 token 变量、无图标/emoji、双皮肤 `ark`/`exhibition`、1100px 最小窗口无横向滚动）：

1. **「处理模式」主栏（替换原 `newtask.js:93-99` 的禁用下拉）**：
   - 字段标题：`处理模式`
   - 控件行（`.field__row`）：
     - 模式选择下拉 `select#newtask-mode-select.select`：渲染 5 个内置模式（带 `（内置）` 标记）与用户自定义模式；选中值绑定 `state.modeId`，切换时调用 `WB.rpc("task_mode.select", { id })` 并同步 `state.steps`。
     - `button#newtask-mode-toggle.btn`：文案 `配置模式`（展开时为 `收起配置`），点击切换卡片内模块编排面板显隐（`state.editorOpen`）。
     - `button#newtask-mode-saveas.btn.btn--ghost`：文案 `另存为`，点击弹出输入新模式名称对话框（或行内输入框）调用 `task_mode.save`。
     - `button#newtask-mode-delete.btn.btn--ghost`：文案 `删除`，当选中内置模式时 `disabled = true`；选中自定义模式时可点，点击前弹出 `ui.modal` 确认框，确认后调 `task_mode.delete`。
   - 步骤链常驻摘要行（`div#newtask-mode-summary.field__help`）：
     - 当 `state.steps.length === 0` 时显示：`仅获取源视频入库，不自动执行后续模块。`
     - 当 `state.steps.length > 0` 时按序拼接显示：`执行顺序：1. 语音转录 → 2. 内容总结 → 3. 切片候选生成`（若含 `合并片段` 则标注 `合并片段（手动确认）`）。

2. **卡片内平铺展开的「模块编排面板」（`div#newtask-mode-editor.nt-mode-editor`，形态 A）**：
   - 当 `state.editorOpen === true` 时在「链接」卡片下半部展开：
   - **上半区：已启用步骤列表（`div.nt-mode__steps`）**：
     - 标题行：`已启用模块（按自上而下顺序执行）` + 右侧提示 `切片候选依赖内容总结；字幕/总结模块依赖语音转录`。
     - 若 `state.steps` 为空，显示一行浅色提示 `当前未启用后续模块（仅下载或导入源视频）。可从下方点击添加模块。`
     - 若非空，每步渲染为一张符合 `DESIGN.md §2.1` 的单行平铺卡片 `div.styles__card.nt-mode__step[data-step-module="<module>"]`：
       - **左侧（`.styles__card-text`）**：
         - `.styles__card-title`：`{index + 1}. {模块中文名}`（若为 `merge.run` 则带说明标签 `手动确认节点`）
         - `.styles__card-hint`：简短机制说明（如 `合并片段`：`先导入/确认待合成片段，合并成片作为下一步依据`；`字幕优化`：`跑完自动应用落库并保留回滚快照`；`切片候选生成`：`依赖内容总结，自动结合总结大纲挑切片`）。
       - **右侧（`.styles__card-control.row`）**：
         - **可选关键形态下拉**（仅对 D5 规定的 5 个有形态分支的模块渲染紧凑 `select.select`，改值立即更新 `step.params` 并标记 `state.modeDirty = true`）：
           1. `merge.run`：`快速拼接（失败转精确）` (`quick`) / `精确重编码` (`precise`)
           2. `subtitle.translate`：`目标语言：跟随设置` (`""`) / `中文` (`zh`) / `英文` (`en`) / `日文` (`ja`)
           3. `video.export`：`烧录硬字幕视频` (`hard`) / `封装软字幕视频` (`soft`) / `仅导出字幕文件 (SRT+ASS)` (`subtitles_only`)
           4. `summary.run`：`角色：跟随设置默认` (`""`) / 各有效角色选项
           5. `clip.analyze`：`高光短切片 + 长文分段` (`all`) / `仅高光短切片` (`highlight`) / `仅长文分段` (`segment`)
         - **顺序与移除按钮**：
           - `button.btn.btn--ghost.nt-step__up`（文案 `上移`）：若已在首项，或上移后违反硬前置依赖（调用前端同构 `canMoveStep(steps, idx, -1)` 判定），则 `disabled`；
           - `button.btn.btn--ghost.nt-step__down`（文案 `下移`）：若已在末项，或下移后违反硬前置依赖，则 `disabled`；
           - `button.btn.btn--ghost.nt-step__remove`（文案 `移除`）：点击移除该模块；若后面有依赖它的模块（例如移除 `内容总结` 时列表里有 `切片候选生成`），自动连带移除依赖它的下游模块并 toast 提示 `"已同步移除依赖它的下游模块：切片候选生成"`。
   - **下半区：可添加模块池（`div.nt-mode__pool`）**：
     - 标题：`点击添加模块`
     - 列出所有尚未在 `state.steps` 中的模块按钮 `button.btn.btn--ghost.nt-pool__add[data-add-module="<module>"]`（文案 `+ {模块中文名}`）。
     - 点击某模块按钮时：
       - 若该模块为 `merge.run`（合并片段）：默认插入到第 1 步（索引 0）；
       - 若该模块有硬前置依赖（如点击 `+ 切片候选生成` 需要 `transcribe` 和 `summary.run`）：自动检查当前 `state.steps` 中（最后一个 `merge.run` 之后）是否已含前置模块，缺失的前置模块**自动按序一并补齐**并弹 `ui.toast("已自动补齐前置模块：语音转录 → 内容总结", "info")`。
   - **面板底栏（`div.nt-mode__foot.row`）**：
     - 若当前选中的是用户自定义模式（`!currentMode.builtin`）：显示 `button#newtask-mode-save.btn.btn--primary`（文案 `保存当前模式`，调用 `task_mode.save` 原地更新）与 `button#newtask-mode-rename.btn`（文案 `重命名`）；
     - 始终显示：`button#newtask-mode-saveas-inline.btn`（文案 `另存为新模式`）与 `button#newtask-mode-reset.btn.btn--ghost`（文案 `恢复当前模式默认`，回滚未保存的 `steps` 改动）。

3. **「待合并片段清单 / 待手动合并确认」卡片（`div#newtask-merge-card`，D8）**：
   - **何时显示**：
     - 条件 ①：当前选中处理模式的第 1 步是 `合并片段 (merge.run)`（此时卡片常驻显示，供用户先导入/添加需要合成的片段并排好顺序）；
     - 条件 ②：或者后端存在挂起的 `waiting_merge` 会话（B站多集下载完成到达第 1 步合并，或流水线跑完前序步骤到达中间的 `合并片段` 节点）。
   - **卡片内容**：
     - 头部：标题 `待合并片段清单（手动确认后合并，成片作为下一步执行依据）` + 右侧段数标签 `已选 N 段`。
     - 操作栏：
       - `button#newtask-merge-add-local.btn`：文案 `添加本地片段`（调 `fs.pick` 多选本地视频追加到清单，**不自动开跑**）；
       - `input#newtask-merge-title.input`：占位符 `合并后的新项目标题（可选，留空自动生成）`；
       - 拼接模式下拉（与步骤里的 `merge.run` `mode` 同步：`快速拼接` / `精确重编码`）。
     - 片段有序列表（`div.nt-merge__list`）：
       - 每行显示：`序号` | `文件名 / 视频标题` | `button(上移)` | `button(下移)` | `button(移除)`。
     - 底部主动作按钮：
       - `button#newtask-merge-confirm.btn.btn--primary`：文案 `开始合并并执行后续任务（N 段）`（当 `segments.length < 2` 时 `disabled = true`）。
       - 点击后调用 `WB.rpc("task_mode.confirm_merge", { pending_id, paths, mode, title, steps })`，提交 `merge.run` 并在合并完成后自动立项接力跑后续模块！

4. **「开始下载」与「选本地文件」联动当前处理模式（D7.3、D8）**：
   - **在线链接「开始下载」按钮**：
     - `WB.rpc("download.start", { ..., mode_id: state.modeId, steps: state.steps })`。
     - 若 `state.steps` 非空，按钮文案从 `"开始下载（N 集）"` 动态反映处理模式，例如 `"开始下载并按模式处理（N 集）"`。
   - **「选本地文件」按钮**：
     - 当当前模式的第 1 步是 `合并片段 (merge.run)` 时：点「选本地文件」将选中的文件追加进 `#newtask-merge-card` 的【待合并片段清单】中（因为合并片段是手动模块，需用户确认顺序后再点「开始合并并执行后续任务」）。
     - 当当前模式的第 1 步不是 `合并片段` 时：点「选本地文件」调用 `WB.rpc("import.local", { paths: ..., recursive: true, mode_id: state.modeId, steps: state.steps })`；后端导入生成 `project_ids` 后，若 `steps` 非空，立即自动对这些导入的项目启动 `steps` 流水线！

---

## 四、分阶段执行流程与子代理派工指令模板（`lead` 直接复制派工）

> **执行纪律**：每个阶段遵循 `lead 派发实现子代理 → 实现子代理自测返回 DONE → lead 派发 spec-and-quality-reviewer 双阶段审查 → 审查 APPROVED → lead 向用户展示结果并等待确认 → 用户确认后 lead 执行显式 pathspec 的 git commit` 的标准闭环。

---

### 阶段 0：`lead` 开工基线与前序单入库核查（`lead` 亲自执行，只读）
1. 检查工作区状态与最近提交：
   ```powershell
   git status --porcelain
   git log --oneline -5
   ```
   - **硬闸门**：本单排在「字幕样式界面重塑」（`plan-subtitle-style-ui.md`）与「任务列表优化」（`plan-task-list.md`）之后执行。开工前必须确认前两单均已全部 commit 入库且工作区干净（或仅含本单未入库的 `docs/decisions-newtask-modes.md` 与 `docs/plan-newtask-modes.md`）。若前序单尚未完成提交，**立即停下汇报用户**，绝不在半截工作区上抢跑。
2. 阅读 `docs/decisions-newtask-modes.md`、`DESIGN.md`、`AGENTS.md`。
3. 跑基线测试确认绿灯：
   ```powershell
   $env:PYTHONIOENCODING="utf-8"
   $env:PATH="C:\Program Files\Git\cmd;$env:PATH"
   .venv/Scripts/python.exe -m pytest tests/wb/test_config.py tests/wb/test_config_shared.py tests/wb/test_clip_service.py tests/wb/test_jobs.py -q
   npm run test:wb
   ```

---

### 阶段 1：派发 `backend-pipeline-implementer` + 审查子代理（后端模式管理、总结喂切片、手动合并与流水线编排）

#### 4.1 `lead` 派发 `backend-pipeline-implementer` 的 `SubagentContextPacket` 模板
`lead` 启动子代理 `backend-pipeline-implementer`（Role: `"Backend Task Modes & Pipeline Implementer"`），传入以下完整指令包：

```markdown
### 任务目标（Stage 1 · backend-pipeline-implementer）
实现新建任务「自定义处理模式（模块自由组合、先后排序、手动合并门禁与自定义模式保存）」的后端核心引擎、配置持久化、总结大纲注入切片候选提示词、RPC 接口与完整单元测试。

### 独占可写文件（Allowed Write Scope）
1. `video_workbench/core/task_modes.py`（新建）
2. `video_workbench/config.py`
3. `video_workbench/core/clipper.py`
4. `video_workbench/app/service.py`
5. `tests/wb/test_task_modes.py`（新建）

### 严禁事项（Non-Goals & Hard Red Lines）
- 严禁修改 `video_workbench/infra/db.py`（零 schema 迁移）、`video_workbench/app/jobs.py`、`video_workbench/infra/repo.py` 或任何前端 `.js/.css/.html` 文件。
- 严禁让新增配置键出现在 `config.yaml` 中（必须放在 `AppSectionConfig` 即 `cfg.app` 段，只落盘 `workbench.json`，守住 `tests/wb/test_config_shared.py`）。
- 严禁破坏 `tests/wb/test_clip_service.py`（直接调 `clip.analyze` 不带 `require_summary=True` 时，若库里无总结则 `summary_context=""` 照跑；库里有总结则自动提取注入；流水线调用时传 `require_summary=True` 硬性要求已总结）。
- 严禁对大文件（`config.py`、`clipper.py`、`service.py`）使用「read 全文 + write 整写」，只准用 `edit` 局部替换；改完必查 `git diff --numstat`。
- 严禁执行 `git commit`、`git checkout`、`git reset`。

### 实现规格
严格按照 `docs/plan-newtask-modes.md` 第 3.1–3.5 节实现：
1. 新建 `video_workbench/core/task_modes.py`：
   - 定义 9 大可组合模块 `MODULE_SPECS`（`merge.run`、`transcribe`、`subtitle.optimize`、`subtitle.translate`、`video.export`、`summary.run`、`publish.note`、`summary.collection`、`clip.analyze`、`clip.focus`）及各自的 `label`、`requires`、`manual`、`param_schema` 与默认值。
   - 定义 5 个内置模式 `BUILTIN_TASK_MODES`（`download_only`、`transcribe_summary`[默认]、`refine_sub_summary`、`summary_clips`、`merge_full`）。
   - 实现 `validate_steps(steps)`（检查未知模块、重复模块、以及硬前置依赖偏序：`transcribe` 必须在 `subtitle.optimize / subtitle.translate / video.export / summary.run` 之前；`summary.run` 必须在 `clip.analyze / publish.note / summary.collection` 之前；若中间有 `merge.run` 则其后的字幕/总结依赖必须在 `merge.run` 之后重新满足）与 `ensure_prerequisites(steps, new_module)`（自动按序补齐缺失的前置模块）。
   - 实现 `PipelineCoordinator`：
     - 支持按 `steps` 顺序在后台线程编排单集/多集任务，复用 `service` 现有任务提交方法与 `JobManager` 状态查询；
     - `transcribe` 前若本地缺失当前配置的 Whisper 模型，自动先跑 `model.download` 并等待完成；
     - `subtitle.optimize` 成功后自动调 `service.subtitle_optimize_apply` 落库并留快照；`subtitle.translate` 成功后自动调 `service.subtitle_translation_apply` 落盘；两者失败时仅记日志降级，不阻断后续总结或导出；
     - 策略 1 精准阻断：`transcribe` 失败阻断所有依赖字幕的模块但放行 `clip.focus`；`summary.run` 失败同时阻断 `clip.analyze`、`publish.note`、`summary.collection` 但放行 `subtitle.translate` / `video.export` / `clip.focus`；
     - `summary.collection` 在批次 `>= 2` 个项目均完成 `summary.run` 后自动在末尾触发（单集自动跳过并记日志）；
     - `merge.run` 手动模块门禁：当流水线到达 `merge.run`（B站多集下载后到达第 1 步合并，或跑完 `pre_steps` 到达中间合并）时，暂停并登记一条 `pending_merge` 会话（预填上游产出的最新视频文件路径列表），发 `task_mode.waiting_merge` 事件；当用户调用 `confirm_merge(paths, mode, title, post_steps, pending_id)` 时，执行 `merge.run` 任务，合并成功后自动调用 `import_videos([merged_path], ...)` 将合并成片注册为新的 `wb_project`（设置标题），再在这个新 `merged_project_id` 上继续自动执行 `post_steps`！
2. 修改 `video_workbench/config.py`：
   - 在 `AppSectionConfig` 中新增 `active_task_mode: str = "transcribe_summary"` 与 `task_modes: list[dict[str, Any]] = field(default_factory=list)`。
   - 在 `validate(cfg)` 中校验 `cfg.app.task_modes` 中每个自定义模式的结构与 `validate_steps`。
3. 修改 `video_workbench/core/clipper.py`：
   - 新增 `format_summary_context(summary_content: dict[str, Any] | None) -> str`（提取 `one_line`、`key_points`、`timeline` 拼成全片总结大纲）。
   - 在 `generate()` 中新增 `summary_context: str = ""` 参数，非空时附加到 `prompt` 并写入 `notes`。
4. 修改 `video_workbench/app/service.py`：
   - 在 `WorkbenchService.__init__` 中初始化 `self.pipelines = task_modes_mod.PipelineCoordinator(self)`；
   - 在 `_register_rpc` 注册：`task_mode.list`、`task_mode.select`、`task_mode.save`、`task_mode.delete`、`task_mode.pending_merges`、`task_mode.confirm_merge`、`task_mode.cancel_merge`；
   - 在 `_analyze_job` 中读取 `self.repo.summary_latest(project_id)`：若 `payload.get("require_summary")` 且无总结则抛 `CONFLICT`；若有总结则通过 `clipper.format_summary_context` 构造 `summary_context` 传给 `clipper.generate`；
   - 扩展 `DownloadParams` / `download_start` 与 `ImportParams` / `import_local` 支持可选 `mode_id: str = ""` 与 `steps: list[dict[str, Any]] | None = None`：下载完成或本地导入完成后，按解析出的 `steps` 启动 `self.pipelines.start_for_download(...)` 或 `self.pipelines.start_for_projects(...)`。
5. 新建 `tests/wb/test_task_modes.py`：
   - 测试 5 个内置模式列表与自定义模式保存/重命名/删除及 `workbench.json` round-trip（且 `config.yaml` 不含未知键）；
   - 测试 `validate_steps` 与 `ensure_prerequisites`（验证选 `clip.analyze` 必须有 `transcribe ≺ summary.run ≺ clip.analyze`，顺序颠倒报错，自动补齐顺序正确）；
   - 测试 `_analyze_job` 自动将 `wb_summary` 的 `one_line / key_points / timeline` 注入 `clipper.generate` 的 prompt；
   - 测试流水线自动执行：`transcribe → subtitle.optimize (自动 apply) → summary.run → clip.analyze → publish.note` 全链路跑通；
   - 测试策略 1 精准阻断：当 `summary.run` 失败时，`clip.analyze` 与 `publish.note` 被阻断跳过，而排在后面的 `video.export` 或 `clip.focus` 照常执行；
   - 测试 `merge.run` 手动模块：① 放第 1 步传入 2 段本地视频调 `confirm_merge` → 产出合并 `.mp4` → 自动立项为新 `wb_project` → 在该新项目上自动跑完 `transcribe → summary.run`；② 插在流程中间（或 B站多集下载后）先停在 `waiting_merge` 预填片段，确认合并后立项跑后续步骤。

### 必跑自检命令（返回时必须贴出完整命令与原始输出）
- `$env:PYTHONIOENCODING="utf-8"; $env:PATH="C:\Program Files\Git\cmd;$env:PATH"`
- `.venv/Scripts/python.exe -m pytest tests/wb/test_task_modes.py tests/wb/test_config.py tests/wb/test_config_shared.py tests/wb/test_clip_service.py tests/wb/test_jobs.py -q`
- `.venv/Scripts/ruff.exe check video_workbench/core/task_modes.py video_workbench/config.py video_workbench/core/clipper.py video_workbench/app/service.py tests/wb/test_task_modes.py`
- `.venv/Scripts/ruff.exe format --check --diff video_workbench/core/task_modes.py video_workbench/config.py video_workbench/core/clipper.py video_workbench/app/service.py tests/wb/test_task_modes.py`
- `git diff --numstat`
```

#### 4.2 阶段 1 审查与确认闸门
1. `backend-pipeline-implementer` 返回 `DONE` 后，`lead` 先执行 `git add video_workbench/core/task_modes.py tests/wb/test_task_modes.py`（防新建文件未跟踪丢失），再派发只读子代理 `spec-and-quality-reviewer` 逐条核查 §3.1–§3.5、既有测试兼容性与 `ruff` 三数。
2. 审查通过后，`lead` **暂停并向用户汇报阶段 1 改动、测试与 ruff 原始回显**。
3. 获用户确认后，`lead` 执行提交：
   ```powershell
   git commit -m "feat(pipeline): 新增自定义处理模式引擎、总结大纲注入切片与手动合并门禁" -- docs/decisions-newtask-modes.md docs/plan-newtask-modes.md video_workbench/core/task_modes.py video_workbench/config.py video_workbench/core/clipper.py video_workbench/app/service.py tests/wb/test_task_modes.py
   git log --oneline -1
   ```

---

### 阶段 2：派发 `frontend-newtask-implementer` + 审查子代理（新建任务页处理模式编排面板与待合并清单）

#### 4.3 `lead` 派发 `frontend-newtask-implementer` 的 `SubagentContextPacket` 模板
`lead` 启动子代理 `frontend-newtask-implementer`（Role: `"Frontend NewTask Mode Editor Implementer"`），传入以下完整指令包：

```markdown
### 任务目标（Stage 2 · frontend-newtask-implementer）
在 `newtask.js` 中将原本禁用的「处理模式」下拉改造为完整的「处理模式选择 + 步骤链预览 + 卡片内平铺展开的模块编排面板（形态 A）+ 手动合并片段清单卡片 + 选本地文件联动」，并同步 `mock.js` 与 `app.css`。

### 独占可写文件（Allowed Write Scope）
1. `video_workbench/web/js/pages/newtask.js`
2. `video_workbench/web/js/mock.js`
3. `video_workbench/web/css/app.css`

### 严禁事项（Non-Goals & Hard Red Lines）
- 严禁修改任何 `.py` 文件、`video_workbench/web/css/tokens.css`、`video_workbench/web/js/app.js` 或 `tests/**`。
- `app.css` 中严禁出现任何 `#RRGGBB` / `rgb()` / `rgba()` 硬编码颜色，只准用 `tokens.css` 语义变量；严禁手绘新 SVG 图标或使用 emoji（遵循 `DESIGN.md`）。
- 严禁回退或破坏 `newtask.js` 中已有的「最近下载」卡片（含 `job.target_title` 展示与 `用 BBDown 重试` 按钮）以及 `download.backends` 探测逻辑。
- 严禁执行 `git commit`、`git checkout`、`git reset`。

### 实现规格
严格按照 `docs/plan-newtask-modes.md` 第 3.6 节实现：
1. `video_workbench/web/js/pages/newtask.js`：
   - 进入页面时拉取 `WB.rpc("task_mode.list", {})` 与 `WB.rpc("task_mode.pending_merges", {})`。
   - 「处理模式」主栏：
     - `select#newtask-mode-select`（渲染 5 个内置模式 + 用户自定义模式）；
     - 按钮组：`#newtask-mode-toggle`（`配置模式` / `收起配置`）、`#newtask-mode-saveas`（`另存为`）、`#newtask-mode-delete`（`删除`，内置模式时 `disabled`，删除自定义模式前必弹 `ui.modal` 确认框）；
     - 步骤链摘要 `#newtask-mode-summary`（显示 `1. 语音转录 → 2. 内容总结 ...`，空步骤显示 `仅获取源视频入库，不自动执行后续模块。`）。
   - 卡片内展开的模块编排面板 `#newtask-mode-editor`（形态 A）：
     - 上半部「已启用模块（按自上而下顺序执行）」：每步用 `.styles__card.nt-mode__step[data-step-module]` 单行平铺卡片，左侧显示序号、模块中文名、一行机制说明；右侧对 5 个有形态分支的模块（`merge.run`、`subtitle.translate`、`video.export`、`summary.run`、`clip.analyze`）提供紧凑 `select.select` 参数下拉，以及 `上移`（`.nt-step__up`）、`下移`（`.nt-step__down`）、`移除`（`.nt-step__remove`）按钮。
     - 前端同构依赖守卫：
       - `transcribe` 必须在 `subtitle.optimize / subtitle.translate / video.export / summary.run` 之前；
       - `summary.run` 必须在 `clip.analyze / publish.note / summary.collection` 之前；
       - 若某步上移或下移会破坏上述硬前置依赖，则对应方向的 `上移` / `下移` 按钮置 `disabled`；
       - 移除某模块时，若后续有依赖它的模块（如移除 `内容总结` 时后面有 `切片候选生成`），自动一并移除依赖它的下游模块并 `ui.toast` 提示。
     - 下半部「点击添加模块」池（`.nt-mode__pool`）：渲染未启用模块的 `+ 模块名` 按钮（`[data-add-module]`）；点击时若缺前置依赖（如直接点 `+ 切片候选生成`），自动按序把缺失的前置模块（`语音转录`、`内容总结`）一起补齐并 `ui.toast` 提示；点 `+ 合并片段` 默认插到第 1 步。
     - 面板底部：自定义模式显示 `#newtask-mode-save`（`保存当前模式`）与 `#newtask-mode-rename`（`重命名`）；始终显示 `#newtask-mode-saveas-inline`（`另存为新模式`）与 `#newtask-mode-reset`（`恢复当前模式默认`）。
   - 「待合并片段清单 / 待手动合并确认」卡片 `#newtask-merge-card`：
     - 当当前模式的第 1 步是 `merge.run`，或存在后端 `pending_merges`（`waiting_merge`）时渲染；
     - 支持 `添加本地片段`（`#newtask-merge-add-local`，调 `fs.pick` 追加文件进清单，不自动开跑）、修改合并标题 `#newtask-merge-title`、对片段 `上移 / 下移 / 移除`、以及点击 `#newtask-merge-confirm`（`开始合并并执行后续任务（N 段）`，`< 2` 段时 `disabled`）调用 `task_mode.confirm_merge`。
   - 联动 `download.start` 与 `import.local`：
     - `start()` 调 `download.start` 时带上 `mode_id: state.modeId, steps: state.steps`；
     - `importLocal()`：若当前模式第 1 步是 `merge.run`，选出的本地文件加入 `state.mergeSegments` 清单等待用户确认顺序后点开始合并；否则调 `import.local` 时带上 `mode_id: state.modeId, steps: state.steps` 自动跑流水线。
2. `video_workbench/web/js/mock.js`：
   - 实现 `task_mode.list`、`task_mode.select`、`task_mode.save`、`task_mode.delete`、`task_mode.pending_merges`、`task_mode.confirm_merge`、`task_mode.cancel_merge` 的完整内存态 mock 响应，并与后端返回结构 100% 同构；
   - `download.start` 与 `import.local` 在 mock 模式下记录传入的 `mode_id` 与 `steps`（挂到 `window.__wbLastTaskStart` 便于 `frontend_test.js` 断言），当 `steps` 含后续模块时同步向 mock `JOBS` 推入对应类型的演示任务。
3. `video_workbench/web/css/app.css`：
   - 补齐 `.nt-mode-editor`、`.nt-mode__steps`、`.nt-mode__step`、`.nt-mode__pool`、`.nt-mode__foot`、`.nt-merge__list`、`.nt-merge__row` 样式，100% 使用 `tokens.css` 变量。

### 必跑自检命令（返回时必须贴出完整命令与原始输出）
- `node -c video_workbench/web/js/pages/newtask.js`
- `node -c video_workbench/web/js/mock.js`
- `$env:PYTHONIOENCODING="utf-8"; .venv/Scripts/python.exe scripts/check_colors.py`
- `$env:PYTHONIOENCODING="utf-8"; .venv/Scripts/python.exe -m pytest tests/wb/test_web_tristate.py -q`
- `git diff --numstat`
```

#### 4.4 阶段 2 审查与确认闸门
1. `frontend-newtask-implementer` 返回 `DONE` 后，`lead` 派发 `spec-and-quality-reviewer` 核查 `DESIGN.md` 合规性（无图标、无 emoji、纯 token、单层平铺卡片）、依赖守卫同构性与 `check_colors.py`。
2. 审查通过后，`lead` **暂停并向用户汇报阶段 2 改动与自检原始回显**。
3. 获用户确认后，`lead` 执行提交：
   ```powershell
   git commit -m "feat(newtask): 新建任务页实现自定义处理模式编排面板、手动合并清单与本地文件联动" -- video_workbench/web/js/pages/newtask.js video_workbench/web/js/mock.js video_workbench/web/css/app.css
   git log --oneline -1
   ```

---

### 阶段 3：派发 `parity-test-implementer` + 审查子代理（前端契约测试、牙齿验红与双皮肤截图）

#### 4.5 `lead` 派发 `parity-test-implementer` 的 `SubagentContextPacket` 模板
`lead` 启动子代理 `parity-test-implementer`（Role: `"Frontend Parity & Screenshot Verifier"`），传入以下完整指令包：

```markdown
### 任务目标（Stage 3 · parity-test-implementer）
在 `tests/wb/frontend_test.js` 中补齐新建任务「自定义处理模式（模块自由组合、先后排序、前置依赖补齐与守卫、模式另存为/删除、手动合并片段清单、选本地文件联动）」的契约测试，更新 `scripts/shoot_wb.py` 产出双皮肤双尺寸验收截图，并跑通全量测试套件。

### 独占可写文件（Allowed Write Scope）
1. `tests/wb/frontend_test.js`
2. `scripts/shoot_wb.py`

### 严禁事项（Non-Goals & Hard Red Lines）
- **严禁修改 `video_workbench/**` 下的任何产品代码**！若测试或截图发现产品代码 bug，立即返回 `BLOCKED` + 失败原因，交 `lead` 派回给实现子代理修复。
- 严禁删减 `frontend_test.js` 中任何既有测试（包括前序单 `plan-task-list.md` 的任务中心 8 分类与 `newtask.js` 最近下载测试）。
- 牙齿验红只准在 `%TEMP%` 副本或进程内临时猴补上做，严禁改坏工作区文件。
- 严禁执行 `git commit`、`git checkout`、`git reset`。

### 实现规格
1. 在 `tests/wb/frontend_test.js` 中新增以下契约测试用例：
   - `新建任务处理模式：默认加载 5 个内置模式且默认选中「转录与总结」，可切换模式并更新步骤摘要`；
   - `新建任务处理模式：展开编排面板，点「+ 切片候选生成」自动按序补齐「语音转录 → 内容总结」，且违反依赖的上下移按钮禁用`；
   - `新建任务处理模式：修改模块顺序与行内形态参数后可「另存为」自定义模式；内置模式禁用删除，自定义模式删除必弹确认框`；
   - `新建任务处理模式：当包含手动模块「合并片段」时展示待合并片段清单，导入多段本地文件可排序，点确认合并后触发 task_mode.confirm_merge`；
   - `新建任务处理模式：「开始下载」与「选本地文件」均携带当前选中的 mode_id 与 steps 触发流水线`。
2. 在 `scripts/shoot_wb.py` 中新增新建任务页截图场景（输出到 `build/shots/newtask-modes/`，覆盖 1440×900 与 1100×720 × `ark`/`exhibition` 双皮肤）：
   - 场景 1：模块编排面板展开态（展示有序步骤卡片、行内形态下拉、上下移按钮与可添加模块池）；
   - 场景 2：选中「合并片段并全套处理」模式时的【待合并片段清单】展示态。

### 必跑自检命令（返回时必须贴出完整命令与原始输出）
- `$env:PYTHONIOENCODING="utf-8"; $env:PATH="C:\Program Files\Git\cmd;$env:PATH"`
- `.venv/Scripts/python.exe scripts/check_colors.py`
- `npm run test:wb`
- `.venv/Scripts/python.exe -m pytest tests/wb -q`
- `.venv/Scripts/ruff.exe check .`
- `.venv/Scripts/ruff.exe format --check --diff .`
```

#### 4.6 阶段 3 审查、`de-slop` 审图与确认闸门
1. `parity-test-implementer` 返回 `DONE` 后，`lead` 派发 `spec-and-quality-reviewer` 审查测试覆盖度、核查 `build/shots/newtask-modes/` 截图效果（对照 `DESIGN.md` 第 4 节 `de-slop` 清单：无图标/emoji、无渐变发光、单层卡片、字号 ≤4 种且 ≥12px、1100px 窄窗无横向溢出）及 `ruff` 三数。
2. 审查通过后，`lead` 按 `prove-it` 格式向用户汇报「做了什么（含各子代理分工产出）/ 测试原始输出（含 ruff 三数）/ 验收截图 / 没验证到的」，**暂停等待用户确认**。
3. 获用户确认后，`lead` 执行提交：
   ```powershell
   git commit -m "test(newtask): 补齐自定义处理模式编排、依赖守卫与手动合并的前端契约测试及截图" -- tests/wb/frontend_test.js scripts/shoot_wb.py
   git log --oneline -1
   ```

---

### 阶段 4：`lead` 版本发布（仅在阶段 3 获用户明确验收确认后由 `lead` 执行）
1. `lead` 读取 `video_workbench/__init__.py` 当前 `__version__`，将 patch 号 +1。
2. 跑版本一致性测试：`.venv/Scripts/python.exe -m pytest tests/wb/test_version_owner.py -q`。
3. 显式 pathspec 提交并打 tag、发 GitHub Release（注意本机代理 `http://127.0.0.1:8080`）：
   ```powershell
   git commit -m "chore(release): 抬版本号 -> vX.Y.Z" -- video_workbench/__init__.py
   git log --oneline -1
   $env:HTTP_PROXY="http://127.0.0.1:8080"
   $env:HTTPS_PROXY="http://127.0.0.1:8080"
   git tag -a vX.Y.Z -m "vX.Y.Z: 新建任务自定义处理模式与模块自由编排"
   git push origin main --tags
   gh release create vX.Y.Z --title "vX.Y.Z 新建任务自定义处理模式与模块自由编排" --notes "..."
   ```
