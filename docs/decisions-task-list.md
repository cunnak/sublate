# 任务列表（任务中心）改版 · 决策记录

> 状态：已全部确认（D0–D12）。
> 拷打强度：3 档（细问）。记录方式：结论 + 理由。
> 对应执行计划书：`docs/plan-task-list.md`（交 DeepSeek 以智能体团队协作模式执行）。

## 已确认决策（D0–D8）

| 编号 | 议题 | 选择 | 结论与理由 |
|---|---|---|---|
| D0 | 拷打强度与记录方式 | 3 档（细问） | 采用 3 档（细问）检查目标、约束、取舍与默认假设；结论落盘 `docs/decisions-task-list.md`，对齐完成后输出 `docs/plan-task-list.md` 交 DeepSeek 执行，与字幕样式页交付规格保持一致。 |
| D1 | 改版作用范围 | C（三处联动） | **「任务中心」弹窗（`app.js`）+「新建任务 → 最近下载」卡片（`newtask.js`）+ 底栏状态条文案（`#status-jobs-text`）**一起按新分类与新标题体系改版。保证全应用对「任务叫什么、归哪一类」只有一个口径，同时消除「最近下载」只显示 `job_xxxx` 裸 ID 的问题。 |
| D2 | 任务分类维度与展现形态 | 按业务环节细分 + 形态 1（顶部横向 Chips） | 将任务按业务环节细分为独立分类，不再把转录与字幕、总结与切片、导出与合并混在同一桶里。界面采用顶部横向分类 Chips（复用 `.lib-chips` / `.lib-chip` 胶囊样式，带数量角标），点选切换下方单列任务列表，避免弹窗内折叠分组过长。 |
| D3 | 视频名称展示格式与数据源 | 格式 B + 后端统一产 `target_title` | **前端展示（格式 B）**：以视频/目标名称（`target_title`）为主标题，任务类型中文名作为前置标签（去掉原先面向开发者的 `· download.item` 等内部英文 `type` 后缀），超长单行截断并带 `title` 悬停全名；无独立 `target_title` 时主标题回退为任务类型中文名。<br>**后端真源**：在 `repo.py` 的 `job_get` 与 `job_list` 出口统一计算并装饰 `target_title` 字段（优先关联 `wb_project.title`，下载任务与跨视频/系统任务按 payload/result 规则提取：多P带分P名、多集批次带合集名与集数、合集总结带合集名、合并片段带输出文件名与段数、模型下载带模型名），前端只读 `job.target_title`，不在 JS 里猜各类 payload 结构。 |
| D4 | 分类边界归属（切片产出与系统任务） | 归法 2 + 选项 B（共 8 大业务/系统类 + 全部） | 1. **切片归属（归法 2）**：按发起页面划分，所有 `clip.*` 任务（`clip.analyze`、`clip.focus`、`clip.copy`、`clip.export`、`clip.deliver`）统一归入 **`切片`**；**`导出`** 专门指字幕页发起的视频导出（`video.export`）。<br>2. **系统任务（选项 B）**：新增第 8 个分类 **`系统`**，收录 `model.download`（模型下载）、`cuda.install`（CUDA 运行库安装）、`dev.demo`（演示任务）。<br>3. **完整 9 个 Chip 顺序**：`全部` / `下载` / `转录` / `字幕` / `总结` / `切片` / `导出` / `合并` / `系统`。 |
| D5 | 底栏状态条文案格式 | B（按需显示非零项） | 底栏 `#status-jobs-text` 只统计 `running` 与 `queued` 任务（并按 D6 排除单集 `download.batch` 父任务）：<br>- **空闲（全为 0）**：显示 `无进行中任务`（`#status-dot` 为 `data-active="false"`）；<br>- **有在跑/排队任务**：按 8 大分类顺序只拼接计数 > 0 的分类，以 ` · ` 分隔（例如 `下载 2 · 转录 1`），避免底栏常驻 8 项零值造成视觉噪音。 |
| D6 | 批量下载父子任务共处策略 | A（单集隐藏父任务，多集保留父任务） | 1. 当 `download.batch` 仅含 **1 集**（`payload.items.length === 1` 或 `payload.page_count === 1` 或 `result.total === 1`）时，任务中心与底栏状态条**隐藏该单集 `download.batch` 父任务**，只显示/统计对应的 1 条 `download.item` 子任务，消除单视频下载出现两行重名记录、底栏计数变 2 的问题。<br>2. 当 `download.batch` **> 1 集**时，任务中心同时保留父任务（`[批量下载] 合集名（共 N 集）`，看总进度与整批取消）和各子任务（`[单条下载] 视频名 · P1 ...`）。<br>3. 「新建任务 → 最近下载」卡片（`newtask.js`）不受影响，仍读取全部 `download.batch` 记录，并将行标题从裸 `job.id` 换为 `job.target_title || job.id`。 |
| D7 | 零计数 Chip 交互与列表容量上限 | 7.1 选 B（始终可点）+ 7.2 升至 100 条 | 1. **计数为 0 的分类 Chip 始终可点**：不置灰、不加 `disabled`，点击后列表区显示对应分类的空态提示，方便用户主动确认某分类下当前无任务。<br>2. **容量升至 100 条**：后端 `service.job_list` 默认 `limit` 从 `50` 升至 `100`，前端 `applyJobs` 从 `.slice(0, 30)` 升至 `.slice(0, 100)`，防止一次几十集的合集下载把其它分类的历史任务挤出列表。 |
| D8 | 执行模式：智能体团队协作与子代理分工 | `lead` 主控 + 4 个专职子代理（`subagent-driven-development`） | DeepSeek 执行计划书时必须开启智能体团队协作（Agent Team / Subagents），不得由主代理单线程包办全部读写。按**严格互不重叠的文件写权限（Disjoint Write Scope）**划分为：<br>1. `lead`（主控协调者）：唯一拥有 Git stage / commit / tag / release 与向用户汇报确认闸门权限；<br>2. `backend-implementer`（后端子代理）：独占 `repo.py`、`service.py`、`test_jobs.py`；<br>3. `frontend-implementer`（前端子代理）：独占 `index.html`、`app.js`、`newtask.js`、`mock.js`、`app.css`；<br>4. `parity-test-implementer`（契约测试与截图子代理）：独占 `frontend_test.js`、`shoot_wb.py`（禁改产品代码）；<br>5. `spec-and-quality-reviewer`（只读审查子代理）：在每阶段实现完成后执行「规格合规 + 代码质量/de-slop」双阶段独立审查。 |


## 追加决策（D9–D12，2026-11-24 确认）

| 编号 | 议题 | 选择 | 结论与理由 |
|---|---|---|---|
| D9 | 本轮解释器与命令工作目录 | 固定外部 venv + 一律在 `repo/` 下执行 | 全部 Python / ruff 命令固定用 `C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe` 与同目录 `ruff.exe`。依据：`repo/build/video_workbench/Analysis-00.toc` 只记录该 venv 与 `…\Programs\Python\Python314` 两个解释器根；`dist/VideoWorkbench-0.3.5.zip` 全为 `cp314` 二进制。**所有命令必须在 `repo/` 工作目录下执行**，保证 import 的是 `repo/video_workbench` 而不是旧目录代码。`repo/.venv` 缺失记成环境债，不在发布窗口内补建。 |
| D10 | Release 资产范围 | v0.3.6 不补传，v0.3.7 直接重打 | v0.3.6 的 release 资产为空是既成事实，但 v0.3.7 已包含 v0.3.6 的全部改动，无需重复打包。阶段 5 直接重打 v0.3.7 的 PyInstaller 包并上传到 v0.3.7 Release，不等用户补 0.3.6。 |
| D11 | zip 生成方式 | 方案 a：阶段 5 临时命令压缩 | 不改 `scripts/build_wb.py`，保持 Scope Fence 干净；产物 `dist/VideoWorkbench-0.3.7.zip`。压缩时保留 `VideoWorkbench` 目录结构——按 0.3.5 实测布局（zip 根为 `VideoWorkbench.exe` + `_internal/`，无外层包装目录），即压 `dist/VideoWorkbench/*` 的内容。 |
| D12 | `video_workbench.spec` 被忽略 | 本单不改 `.gitignore`、不入库 | `.gitignore:36` 的 `*.spec` 不动，避免触碰 `sync_mirror` 的 `.gitignore` 门禁；构建直接读本机工作树现有 spec，在交付的「没验证到的 / 已知边界」里如实注明「干净 clone 复现不出发布包」。 |
