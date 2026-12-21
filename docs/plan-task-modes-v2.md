# 处理模式 v2（22 模块工作流编排、切片人工确认与全站复用）· 施工计划书

> 依据决策档：[decisions-task-modes-v2.md](./decisions-task-modes-v2.md)（D0–D9 已全部封板）
> 基线状态：仓库 `c:\Users\b1596\Desktop\videoworkbench（dsh）\repo`，分支 `main` @ `056da68`（`v1.4.4`）
> **工作区基线提醒**：开工前先核 `git status --short`（当前存在若干 `desktop/e2e/*/evidence/`、`video-workbench.log`、`wb-desktop-accept-*/` 等未跟踪临时目录，严禁 `git add -A`，所有 `git commit` 必须使用显式 `-- <pathspec>`）。建议从 `main` 切出独立特性分支 `feat/task-modes-v2` 施工。
> **协作模式**：新 AGY 会话担任总控指挥 + 唯一本地写入/测试/审查/Git 提交责任人；外部施工端（Gemini 网页端）按批次接收自包含上下文包产出代码方案与完整补丁；AGY 落盘后必须**独立审查 diff + 实跑后端/前端/真业务闭环门禁**，发现缺陷打回重改，每批交付实测证据并**等用户明确确认后**再 `git commit`。

---

## 一、目标、完整模块目录与架构契约

### 1.1 22 个可组合模块权威目录（`video_workbench/core/task_modes.py`）

`MODULE_GROUPS` 定义 4 个有序分组，前端与后端共用同一份真源（禁止前端硬编码第二份目录）：

| 分组 (`group`) | 模块 ID (`module`) | 中文名 (`label`) | 硬前置 (`requires`) | 手动节点 (`manual`) | 行内核心参数 (`tier="primary"`, ≤2) | 折叠高级参数 (`tier="advanced"`, 均默认跟随设置) | 已有产物智能跳过规则（D6，非强制重跑时） |
|---|---|---|---|---|---|---|---|
| `intake`（素材与准备） | `merge.run` | 合并片段 | `[]` | **True** | `mode`（`auto` / `quick` / `precise`） | 无 | 不跳过（显式手动合并节点） |
| `intake` | `media.proxy` | 生成编辑代理 | `[]` | False | 无 | 无 | 已有就绪代理（`media_proxy_status.ready`）则跳过 |
| `subtitle`（字幕） | `transcribe` | 语音转录 | `[]` | False | `engine`（跟随设置 / 可用引擎）、`language`（跟随设置 / 自动 / 中 / 英 / 日） | 无 | 已有 `wb_transcript` 则跳过（保护人工精修字幕） |
| `subtitle` | `subtitle.split` | 智能断句 | `["transcribe"]` | False | `allow_no_words`（跟随设置 / 仅词级 / 字数估算） | 无 | 跟随已有字幕（默认执行；无词级按参数跳过） |
| `subtitle` | `subtitle.optimize` | 字幕优化 | `["transcribe"]` | False | 无 | 无 | 不自动跳过（显式编排即执行，自动留 `transcript.prev.json` 快照） |
| `subtitle` | `subtitle.translate` | 字幕翻译 | `["transcribe"]` | False | `target`（跟随设置 / `zh` / `en` / `ja`）、`mode`（`standard` 标准 / `reflect` 反思精译） | 无 | 不自动跳过（覆盖写出该语种译文） |
| `subtitle` | `video.export` | 字幕 / 视频导出 | `["transcribe"]` | False | `export_mode`（`hard` / `soft` / `subtitles_only`）、`style_id`（`kind="style"`，跟随默认 / 动态样式表） | `height`（跟随原画 / 1080 / 720）、`strip_punctuation`（跟随设置 / 开 / 关）、`formats`（`srt+ass` / `srt` / `ass` / `vtt` / `all`） | 导出动作，默认每次执行 |
| `summary`（总结与发布） | `summary.run` | 内容总结 | `["transcribe"]` | False | `role`（`kind="role"`，跟随默认 / 动态角色表） | `model`（`kind="model"`，跟随默认 / 动态模型表）、`use_danmaku`（跟随设置 / 开 / 关） | 已有最新 `wb_summary`（且未指定不同角色）则跳过 |
| `summary` | `summary.export` | 导出 Obsidian 笔记包 | `["transcribe", "summary.run"]` | False | `format`（`folder` 文件夹 / `zip` 压缩包） | `include_frames`（含关键帧截图：是 / 否） | 导出动作，默认每次执行 |
| `summary` | `publish.note` | 生成发布草稿 | `["transcribe", "summary.run"]` | False | 无 | 无 | 产出动作，默认每次执行（仅本地草稿，严禁自动发线上） |
| `summary` | `summary.collection` | 合集总览 | `["transcribe", "summary.run"]` | False | 无 | 无 | 批次 ≥2 集收尾触发，单集跳过 |
| `clip`（切片与交付） | `clip.focus` | 主体检测 | `[]` | False | 无 | 无 | 已有主体检测缓存（`clip_focus.ready`）则跳过 |
| `clip` | `clip.analyze` | AI 章节 / 切片分析 | `["transcribe"]`（**D5 解绑总结**） | False | `stage`（`chapters` 仅章节树 / `full` 全片含高光）、`chapter_granularity`（跟随设置 / `compact` 15-30m / `long` 30-60m / `natural` 按主题） | `mode`（`auto` / `single` / `chunked`）、`kinds`（`all` / `highlight` / `segment`，仅 `stage=full` 生效） | 已有候选列表（`len(candidates) > 0`）则跳过 |
| `clip` | `clip.review` | 人工挑片确认 | `["transcribe", "clip.analyze"]` | **True** | 无 | 无 | 不跳过（显式手动确认节点） |
| `clip` | `clip.compact` | 章节自动去水 | `["transcribe", "clip.analyze"]` | False | `compact_level`（跟随设置 / `light` / `standard` / `aggressive`） | `scope`（未过 `clip.review` 时生效：`chapters` 顶层大章 / `sections` 小节 / `all_segments` 全部章节） | 对目标作用域章节执行（已去水且无变更由底层幂等） |
| `clip` | `clip.highlights` | 提取短高光 | `["transcribe", "clip.analyze"]` | False | 无 | `scope`（未过 `clip.review` 时生效：`chapters` 顶层大章 / `all_segments` 全部章节） | 对目标作用域章节执行 |
| `clip` | `clip.refine` | 视觉精析 | `["transcribe", "clip.analyze"]` | False | 无 | `scope`（未过 `clip.review` 时生效：`highlights` 仅高光 / `short` 短候选 / `all` 全部） | 对目标作用域候选执行 |
| `clip` | `clip.copy` | 生成切片文案 | `["transcribe", "clip.analyze"]` | False | 无 | `scope`（`chapters` / `highlights` / `all` / `top_5`） | 对目标作用域候选执行（已有文案默认不重生成） |
| `clip` | `clip.cover` | 抽取封面候选帧 | `["transcribe", "clip.analyze"]` | False | `count`（`4` 帧 / `6` 帧 / `1` 默认首帧） | `scope`（`chapters` / `highlights` / `all` / `top_5`） | 对目标作用域候选执行 |
| `clip` | `clip.chapters.text` | 导出章节时间轴文本 | `["transcribe", "clip.analyze"]` | False | 无 | 无 | 导出动作，每次写出 `chapters.txt` 到输出目录 |
| `clip` | `clip.export` | 切片视频导出 | `["transcribe", "clip.analyze"]` | False | `output_mode`（`batch` 逐条批量 / `merged` 合并为一条）、`aspect`（`16x9` / `9x16` / `1x1`） | `mode`（`precise` / `fast`）、`subtitle_mode`（`none` / `soft` / `hard`）、`style_id`（`kind="style"`）、`vertical_mode`（`center` / `follow`）、`strip_punctuation`、`loudnorm`、`hud_enabled`、`write_chapters`、`bgm_enabled`（沿用设置页 BGM）、`scope`（`chapters` / `highlights` / `all` / `top_5`） | 导出动作，默认每次执行 |
| `clip` | `clip.deliver` | 交付剪辑软件 (NLE) | `["transcribe", "clip.analyze"]` | False | `channel`（`jianying` 剪映 / `davinci` 达芬奇 / `premiere` Premiere） | `place_in_app`（直接放入软件草稿目录：关 / 开）、`order_mode`（`timeline` / `selection`）、`scope`（`chapters` / `highlights` / `all`） | 交付动作，默认每次执行 |

> **关键联动护栏（D7）**：
> 1. **`9:16 + follow` 主体检测联动**：当 `clip.export` 配置为 `aspect="9x16"` 且 `vertical_mode="follow"` 时：前端编排器若检测到步骤中无 `clip.focus`，展示一行内联提示并提供「一键补齐主体检测」动作；后端运行时若尚未跑 `clip.focus` 且无缓存，也记录日志提醒（不静默假装已跟踪）。
> 2. **`clip.chapters.text` 实体落盘**：调用 `service.clip_chapters_text(project_id=..., candidate_ids=...)` 拿到 `text` 后，落盘写至 `{effective_out_dir}/{safe_title}.chapters.txt`（默认项目 `export/` 目录，若用户指定采集输出目录则写到该目录），并在 slot `result` / `stage` 回传路径。
> 3. **排除项（明确 Non-Goals）**：`publish.publish`（真实对外发布）、`clip.topic.compile`（强自由文本主题聚合）不进通用模块池。

### 1.2 8 套内置预设（兼容老 5 套 ID + 新增 3 套，D9）

- **保留既有 5 套 ID 100% 不变**：
  1. `download_only`（仅下载 / 导入）：`[]`
  2. `transcribe_summary`（转录与总结，默认）：`[transcribe, summary.run]`
  3. `refine_sub_summary`（精修字幕与总结）：`[transcribe, subtitle.split, subtitle.optimize, summary.run, publish.note]`
  4. `summary_clips`（总结与切片候选）：`[transcribe, summary.run, clip.analyze(stage="full")]`
  5. `merge_full`（合并片段并全套处理）：`[merge.run(mode="auto"), transcribe, summary.run, clip.analyze(stage="full")]`
- **新增 3 套开箱高频预设**：
  6. `longform_to_nle`（**长录播分章进剪映**）：`[media.proxy, transcribe, clip.analyze(stage="chapters"), clip.review, clip.compact(compact_level="light"), clip.deliver(channel="jianying")]`
  7. `bilingual_hardsub`（**外语双语硬字幕出片**）：`[transcribe, subtitle.split, subtitle.optimize, subtitle.translate(target="zh", mode="standard"), video.export(export_mode="hard")]`
  8. `knowledge_obsidian`（**知识视频出笔记包**）：`[transcribe, subtitle.optimize, summary.run, summary.export(format="folder", include_frames=True), publish.note]`

### 1.3 新增 RPC 与契约增量（同步更新 `rpc_baseline.txt` 165 → 169）

| RPC 名称 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `task_mode.run_projects` | `{ project_ids: string[], mode_id?: string, steps?: TaskModeStep[], out_dir?: string, force_rerun?: boolean }` | `{ pipeline_id?: string, job?: WbJobSnapshot, pending_merge?: PendingMergeItem, count: number }` | 素材库已有 1 或多个项目一键套跑处理模式（D1/D6）；若模式含 `merge.run`：选 ≥2 项目创建 `pending_merge` 返回跳转，选 1 项目抛 `WBError("VALIDATION", ...)` |
| `task_mode.pending_reviews` | `undefined` | `{ items: PendingClipReviewItem[] }` | 查询当前内存中待人工挑片确认的挂起会话列表（每项目一条，D4-2A） |
| `task_mode.confirm_review` | `{ review_id: string, candidate_ids: string[] }` | `{ review_id: string, pipeline_id: string, project_id: string, selected_count: number, resumed: boolean }` | 用户在切片台勾选完候选点「确认并继续后续步骤」，将 `candidate_ids` 注入该项目的 `selected_candidate_ids` 并唤醒流水线继续跑 `clip.review` 之后的步骤（至少选 1 条，空选拦截） |
| `task_mode.cancel_review` | `{ review_id: string }` | `{ canceled: string, items: PendingClipReviewItem[] }` | 取消该项目的待挑片挂起（跳过该项目的切片后续步骤或取消挂起） |

同步扩展 `task_mode.list` 返回值（完全向后兼容，只增不删）：
- 新增 `groups: [{ key, label }]`（4 分组元信息）；
- 新增 `styles: [{ id, name }]`（来自 `style_list()`，供 `kind="style"` 参数）；
- 新增 `models: [{ id, label }]`（来自 `summary_models()`，供 `kind="model"` 参数）；
- 新增 `engines: [{ id, label }]`（来自 ASR 可用引擎列表，供 `transcribe.engine` 参数）；
- 每个 `module` 新增 `group: "intake" | "subtitle" | "summary" | "clip"`，每个 `param` 新增 `tier: "primary" | "advanced"`，支持 `kind: "select" | "role" | "style" | "model" | "bool"`。

同步新增 Sidecar 实时事件（`desktop/shared/ipc-contract.ts` `WbEventMap`）：
- `"task_mode.waiting_review": { pending: PendingClipReviewItem }`
- `"task_mode.pending_reviews": PendingClipReviewsResult`

---

## 二、四批纵向实施计划（Batch 1 → Batch 4）

> **铁律**：严禁跨批混改。每批完成 → AGY 独立审查 diff + 实跑本批验证命令 + 给出实测证据 → **停下等小村确认** → 显式 `git commit -m "..." -- <paths>`。

---

### Batch 1 · 后端模块目录扩容、依赖解绑、新模块执行器与单条容错（纯后端 + 单测）

**目标**：把 22 模块目录、8 套内置预设、D5 依赖解绑、D7 扩展参数、D8 候选作用域与单条隔离容错全部在 Python 侧落地并单测跑通（暂不含 `clip.review` 暂停态和素材库 `run_projects` RPC，留给 Batch 2 聚焦状态机）。

**涉及文件（精确清单）**：
1. `video_workbench/core/task_modes.py`
   - 升级 `MODULE_GROUPS`、`MODULE_ORDER`、`MODULE_SPECS`（22 模块，含 `group` 与参数 `tier="primary" | "advanced"`）；
   - 将 `clip.analyze` 的 `requires` 从 `["transcribe", "summary.run"]` 改为 `["transcribe"]`（D5），并在 `_analyze_clips` 中传 `require_summary=False` + 透传 `stage` / `mode` / `chapter_granularity` / `kinds`；
   - 补齐 8 套 `BUILTIN_TASK_MODES`（保留 5 套旧 ID + 新增 3 套）；
   - 扩展 `validate_steps` / `ensure_prerequisites` / `modules_view`：支持双手动节点（`merge.run`、`clip.review`），其中 `merge.run` 仍触发 `done` 作用域重置，**`clip.review` 不重置 `done`**（仅作为人工确认门禁）；
   - 实现全部新增模块执行方法：
     - `_media_proxy`（调用 `media_proxy_ensure` + 等待 `media.proxy` job）
     - `_summary_export`（同步调用 `summary_export`，`kind="sync"`）
     - `_clip_compact_batch` / `_clip_highlights_batch` / `_clip_refine_batch` / `_clip_copy_batch` / `_clip_cover_batch`（基于统一辅助 `_resolve_clip_scope(project_id, params, state)` 取目标 `candidate_ids`，逐条或按需并发调用现有 RPC 并等待终态，遵循 **D8-2A 单条隔离容错**：部分成功落 `partial_ok` 并记录失败明细，0 条成功才抛错阻断下游；`_clip_highlights_batch` 产出的新高光 ID 自动追加到 `state["generated_highlight_ids"]` 供下游含高光作用域消费，遵循 **D8-1A**）
     - `_clip_chapters_text`（调用 `clip_chapters_text` 并落盘写出 `{safe_title}.chapters.txt`，`kind="sync"`）
     - `_clip_export_step`（按 `output_mode` 路由至 `clip_export_batch` 或 `clip_export_merged`，透传全部高级参数与 `out_dir`，等待对应 `clip.export` 批次子任务终态，单条隔离容错）
     - `_clip_deliver_step`（调用 `clip_deliver`，透传 `candidate_ids`、`channel`、`place_in_app`、`order_mode`，等待 `clip.deliver` 终态）
   - 升级已有模块执行方法参数透传：
     - `_transcribe` 透传 `engine` / `language`；
     - `_translate` 透传 `target` / `mode`（`standard` / `reflect`）；
     - `_export` 透传 `export_mode` / `style_id` / `height` / `strip_punctuation` / `formats`；
     - `_summarize` 透传 `role` / `model` / `use_danmaku`；
   - `_slot_kind` 同步识别新 `sync` 模块（`summary.export`、`clip.chapters.text`、`publish.note`）与新手动节点（`clip.review` → `"manual_review"`）。
2. `video_workbench/app/service.py`
   - 扩展 `task_mode_list()` 返回 `groups`、`styles`、`models`、`engines`（均从本服务已有权威方法取，零重复造轮）；
   - 确保 `clip_cover_frames` / `clip_cover` 可被流水线复用且返回产物路径。
3. `video_workbench/web/js/pages/newtask.js`（仅做最小兼容护栏，不重写旧前端）
   - 渲染步骤参数时对新增 `kind`（`style` / `model` / `bool`）安全降级或隐藏，防止旧 `frontend_test.js` / 旧页崩溃。
4. `tests/wb/test_task_modes.py` & `tests/wb/frontend_test.js`
   - 更新旧断言（5→8 内置模式、11→22 模块目录、`clip.analyze` 不再硬依赖 `summary.run`）；
   - 新增单测覆盖：22 模块规范化与依赖偏序、自动补齐前置、`clip.analyze` 有/无总结软参考、`summary.export` / `clip.chapters.text` 真实落盘、`clip.compact/highlights/copy/export/deliver` 作用域透传 + 新高光自动并入（D8-1A）+ 5 条失败 1 条走 `partial_ok` 不阻断（D8-2A）+ 0 条成功阻断下游。

**Batch 1 验收门禁**：
- `.venv\Scripts\ruff.exe check video_workbench\core\task_modes.py video_workbench\app\service.py tests\wb\test_task_modes.py` → 0 errors
- `.venv\Scripts\ruff.exe format --check --diff video_workbench\core\task_modes.py video_workbench\app\service.py tests\wb\test_task_modes.py` → 0 diffs
- `.venv\Scripts\python.exe -m pytest tests/wb/test_task_modes.py tests/wb/test_config_shared.py tests/wb/test_clip_service.py -q` → 全绿
- `npm run test:wb`（如仓库根 `package.json` 含 `frontend_test.js`）→ 全绿

---

### Batch 2 · `clip.review` 人工挑片挂起状态机 + 素材库 `task_mode.run_projects` 幂等套跑（后端 + 契约 + 后端闭环测）

**目标**：完整打通 D1（素材库已有项目套跑）、D4（`clip.review` 每项目独立挂起与续跑）与 D6（智能跳过已有产物 / 强制重跑 / 素材库多选预填合并），并同步锁定 RPC 基线与 TypeScript IPC 契约。

**涉及文件（精确清单）**：
1. `video_workbench/core/task_modes.py`
   - **智能跳过引擎（D6-1A）**：`_run_project` 支持 `force_rerun: bool = False`，提供 `_artifact_ready(project_id, module, params)`：
     - `media.proxy` → 代理已就绪则标 `skipped`（原因「已有编辑代理，已跳过」）；
     - `transcribe` → 已有非空字幕则标 `skipped`（原因「已有字幕，已跳过以保护既有内容」）；
     - `summary.run` → 已有最新总结（且角色匹配或未指定覆写）则标 `skipped`；
     - `clip.focus` → 已有主体检测数据则标 `skipped`；
     - `clip.analyze` → 已有候选列表则标 `skipped`（并允许直接衔接后续 `clip.review` / `clip.export` / `clip.deliver`）；
     - 导出/交付类（`video.export` / `summary.export` / `publish.note` / `clip.chapters.text` / `clip.export` / `clip.deliver`）永远不因已有产物跳过；
     - `force_rerun=True` 时上述全部不跳过（`transcribe` 传 `force=True`）。
   - **`clip.review` 挂起与恢复状态机（D4）**：
     - `PipelineCoordinator` 维护内存挂起表 `_pending_reviews: dict[str, dict[str, Any]]`（与 `_pending` 待合并表同构，按项目独立建 `pr_<id>`，互不阻塞，支持多集并行各自挂起）；
     - `_SUMMARY_KEYS` 新增 `"waiting_review"`；`PipelineRunTracker` 新增 `waiting_reviews: dict[str, str]`（`project_id -> review_id`）及 `enter_waiting_review(project_id, review_id)` / `leave_waiting_review(project_id)`；
     - 快照 `result` 顶层新增 `waiting_review: bool`（任一项目挂起即为 `True`）与 `pending_reviews: [{ review_id, project_id, project_title, candidate_count, remaining_steps }]`；
     - 当某项目单步到达 `clip.review` 时：暂停该项目的后续 `post_review_steps`，建 `PendingClipReviewItem`，标该步槽为 `waiting_review`，发 `task_mode.waiting_review` + `task_mode.pending_reviews` 事件与 Toast 提醒；
     - 实现 `pending_reviews()`、`confirm_review(review_id, candidate_ids)`（校验 `candidate_ids` 非空且均属于该项目 → 写入 `state["selected_candidate_ids"]` → 启动线程继续跑该项目的 `post_review_steps`，全部项目收尾后触发 `_maybe_finish`）、`cancel_review(review_id)`（取消该项目的剩余切片步骤并推快照）；
     - `cancel_pipeline` 与 `shutdown()` 同步清理关联 `_pending_reviews`；
     - `resume_pipeline`（D4-3A 重启续跑）：若原流水线在 `waiting_review` 时被重启标中断，续跑自动继承前置已成功步（转录/分章），再次到达 `clip.review` 时原地重新挂起待挑片，绝不重跑耗时前置。
   - **素材库已有项目套跑入口 `run_for_existing_projects(project_ids, mode_id, steps, out_dir, force_rerun)`（D1 / D6-2A）**：
     - 校验全部 `project_ids` 存在；
     - 若 `steps` 包含 `merge.run`：
       - `len(project_ids) < 2` → 抛 `WBError("VALIDATION", "该处理模式包含「合并片段」，请至少选择 2 个项目")`；
       - `len(project_ids) >= 2` → 若 `pre_steps` 为空，直接创建 `pending_merge`（预填这批项目的源视频路径与标题）并发 `task_mode.waiting_merge` 返回给前端跳转确认合并；若 `pre_steps` 非空，按既有 `_run_pre_then_queue_merge` 执行。
     - 若不含 `merge.run` → 建 `pipeline.run` 父卡并调用 `start_for_projects(..., force_rerun=force_rerun)`。
2. `video_workbench/app/service.py`
   - 注册 4 条新 RPC：`task_mode.run_projects`、`task_mode.pending_reviews`、`task_mode.confirm_review`、`task_mode.cancel_review`。
3. `tests/wb/rpc_baseline.txt`
   - 按字母序追加上述 4 条新 RPC（165 → 169 条）。
4. `desktop/shared/ipc-contract.ts`
   - 保持全部既有导出接口名零删改，增量扩展 `TaskModeModule` / `TaskModeModuleParam` / `TaskModeListResult`、新增 `PendingClipReviewItem` / `PendingClipReviewsResult`、4 条新 RPC 签名与 2 条新事件签名。
5. `tests/wb/test_task_modes.py` & `tests/wb/test_pipeline_run_e2e.py`
   - 新增真实端到端测试：
     1. 多集流水线走 `transcribe → clip.analyze → clip.review → clip.compact → clip.deliver`：第 1 集先挂 `waiting_review` 并放行选定 2 条候选，第 2 集独立挂起互不阻塞，验证下游只作用于勾中的 2 条候选；
     2. 模拟 `waiting_review` 中途 `shutdown()` 重启中断 → `resume_pipeline` 跳过已完成的转录与分章，原地恢复至 `waiting_review`；
     3. `task_mode.run_projects` 智能跳过已有字幕/代理但仍执行 `video.export`，勾选 `force_rerun=True` 后真实重跑；
     4. `task_mode.run_projects` 含 `merge.run` 时，1 个项目被拒，2 个项目生成预填 `pending_merge`。

**Batch 2 验收门禁**：
- `.venv\Scripts\ruff.exe check video_workbench tests/wb/test_task_modes.py tests/wb/test_pipeline_run_e2e.py`
- `.venv\Scripts\python.exe -m pytest tests/wb/test_task_modes.py tests/wb/test_pipeline_run_e2e.py tests/wb/test_sidecar_pipe.py -q`（`test_sidecar_pipe.py` 守卫 `rpc_baseline.txt`）
- `cd desktop && npm run typecheck` → 0 errors

---

### Batch 3 · 桌面端全栈 UI 落地（4 分组编排器 + 素材库套跑入口 + 切片台待确认横幅 + 任务中心折叠卡）

**目标**：按 `DESIGN.md` 与 D1/D4/D7 完成桌面端 4 处用户可见交互闭环，双语零裸中文、三皮肤全覆盖、无 AI 味常驻教学字。

**涉及文件（精确清单）**：
1. `desktop/src/pages/capture-logic.ts`
   - 升级 `resolveParamOptions` 支持 `kind: "select" | "role" | "style" | "model" | "bool"`（读取 `task_mode.list` 返回的 `roles / styles / models / engines`）；
   - 新增 `partitionModuleParams(params)` 将模块参数拆为 `primary` 与 `advanced`，并新增 `countOverriddenAdvancedParams(step, moduleMeta)` 计算高级参数覆写角标数；
   - 新增 `groupModules(modules, groups)` 按 4 分组归类可添加池；
   - 调整 `addStep` / `canMoveStep` / `removeStep`：保持 `merge.run` 置顶锚点逻辑，确保 `clip.review` 不触发置顶或重置前置，且遵循 `requires` 链自动补齐/级联移除；
   - 新增 `needsFocusHint(steps)`：检测 `clip.export` 选了 `9x16 + follow` 且步骤中缺少 `clip.focus`。
2. `desktop/src/pages/capture/ModeConfigDialog.tsx` + 对应 CSS（`desktop/src/styles/business-pages.css`）
   - 可添加模块池升级为 **4 分组布局**（`素材与准备` / `字幕` / `总结与发布` / `切片与交付`），紧凑芯片按钮、零双加号；
   - 每张步骤卡右侧仅渲染 **`tier="primary"` 参数（≤2 个）** +「高级参数 ▸」切换按钮（当有非默认覆写时带计数角标 `高级 (2)`）；点开后在卡片下方就地展开紧凑参数网格渲染 `tier="advanced"`；
   - 若 `needsFocusHint(steps)` 为真，在 `clip.export` 步骤卡底部显示单行轻量提醒 +「一键补齐主体检测」按钮；
   - 全部使用 `Select` / 语义组件（零原生 `<select>`），弹窗内弹层遵循 `--z-floating-menu` 绝不被遮挡。
3. `desktop/src/pages/CapturePage.tsx`
   - 透传 `task_mode.list` 新增的 `groups / styles / models / engines` 给 `ModeConfigDialog`。
4. **素材库一键「运行处理模式」入口**（`desktop/src/pages/LibraryPage.tsx` + 新建 `desktop/src/pages/library/RunModeDialog.tsx`）
   - 在素材库工具栏（选中 ≥1 个项目时高亮可用）新增「运行处理模式」按钮；
   - 点击打开 `RunModeDialog`：选择处理模式（带步骤链预览 + 快捷跳转「配置模式」复用 `ModeConfigDialog`）、可选输出目录、默认不勾选的「强制重跑已有步骤（否则自动跳过已有代理/字幕/总结/章节）」复选框；
   - 确认后调 `task_mode.run_projects`：若返回 `pending_merge`，自动切到采集页聚焦待合并确认清单；否则 Toast 提示「已启动处理流水线」并亮任务中心进度环。
5. **切片台「流水线待挑片确认」横幅**（`desktop/src/pages/ClipPage.tsx` + 新建 `desktop/src/pages/clip/PendingReviewBanner.tsx`）
   - 挂载及监听 `task_mode.waiting_review` / `task_mode.pending_reviews` 事件时，检测当前打开的 `project.id` 是否存在挂起中的 `PendingClipReviewItem`；
   - 若存在，在切片台列表上方渲染一条克制的单行状态横幅（**非教学大卡片**，仅在挂起时出现）：显示 `流水线待挑片确认 · 已选 N 条候选 · 后续将执行：{remaining_steps}` + 主按钮「确认并继续」+ 幽灵按钮「取消后续」；
   - 点击「确认并继续」把当前切片台勾选的 `selectedIds` 提交给 `task_mode.confirm_review`（0 勾选时禁用并提示先勾选候选），成功后横幅收起并通知任务中心续跑。
6. **任务中心折叠卡支持 `waiting_review`**（`desktop/src/panels/jobs-logic.ts`、`desktop/src/panels/jobs/PipelineCard.tsx`、`desktop/src/panels/JobsPanel.tsx`、`desktop/src/panels/jobs/job-events.ts`）
   - `jobStatusBadge`：`status === "running" && result.waiting_review === true` 渲染橙色「待挑片确认」徽章（与 `waiting_merge` 同级优先级）；
   - `stepStatusBadge`：`waiting_review` → 橙色「待挑片」；
   - `stepActionOf`：`waiting_review` → `"review"`（展示「去切片台挑选」按钮，点击切到该 `project_id` 并导航至切片台）。
7. **双语词条与样式**（`desktop/src/i18n/zh-CN.ts`、`desktop/src/i18n/en-US-pages.ts`、`desktop/src/i18n/en-US-shell.ts`、`desktop/src/styles/business-pages.css`）
   - 补齐全部中英文词条（22 模块说明、4 分组、高级参数、素材库运行模式弹窗、切片台确认横幅、任务中心 `waiting_review` 状态），零裸中文、纯 `tokens.css` 语义变量。

**Batch 3 验收门禁**：
- `cd desktop && npm run typecheck && npm run build` → 0 errors
- `node desktop/e2e/parity-b1/unit-checks.mjs` → 全绿（并补充 `capture-logic.ts` 新纯函数与 `jobs-logic.ts` `waiting_review` 断言）
- `.venv\Scripts\python.exe scripts/check_colors.py` → 零硬编码色值
- 真后端手测/Playwright 验证：① 采集页打开 4 分组编排器配一条含高级参数的模式并保存；② 素材库选已有项目运行模式验证智能跳过；③ 切片台收到 `waiting_review` 横幅 → 勾选 2 条候选点「确认并继续」→ 真实产物落盘。

---

### Batch 4 · 全量回归、空白上下文视觉盲审与本地验包

**目标**：端到端业务闭环 E2E、多皮肤双尺寸视觉盲审与全仓门禁收尾。

**核心任务**：
1. **新增端到端 Playwright E2E**（`desktop/e2e/task-modes-v2/run.mjs` 或并入既有 parity 套件，截图一律落 `tmp_path`）：
   - 覆盖 4 条真实业务闭环（零 mock 假状态）：
     - 闭环 1：采集页配置 4 分组模式（含高级参数）→ 持久化重启回读一致；
     - 闭环 2：素材库选中已有项目套跑「知识视频出笔记包」→ 跳过已有转录 → 真实生成总结并落盘 Obsidian 笔记包；
     - 闭环 3：素材库套跑含 `clip.analyze → clip.review → clip.chapters.text` 的模式 → 任务中心亮「待挑片确认」→ 跳转切片台勾选候选点「确认并继续」→ 真实落盘 `chapters.txt` 且父卡转 `succeeded`；
     - 闭环 4：素材库选 1 个项目套跑含 `merge.run` 模式被拦截提示；选 2 个项目自动预填待合并清单。
2. **Playwright 截图 + 空白上下文视觉盲审**（按 `de-slop` 规程）：
   - 产出 `1100×720` 与 `1280×800` × `studio / ark / exhibition` 下「4 分组配置模式弹窗（含展开高级参数）」「素材库运行模式弹窗」「切片台待确认横幅」「任务中心待挑片折叠卡」截图（落 `tmp_path`）；
   - 派全新空白只读视觉盲审会话（只喂截图 + `repo/DESIGN.md`，不喂源码/diff/修改历史），排查裁切、溢出、对比度与 AI 味，整改至盲审通过。
3. **全量离线回归**（单机单进程独占 `pytest`，先将 Git for Windows 置于 PATH 最前）：
   - `.venv\Scripts\ruff.exe check .` & `.venv\Scripts\ruff.exe format --check --diff .`
   - `.venv\Scripts\python.exe -m pytest tests/wb -q`
   - `cd desktop && npm run typecheck && npm run build && npm test`
4. **打包预检（是否抬版本与发 Release 等小村拍板）**：
   - 如改了 Python 侧代码，交付最终安装包前需重编 sidecar 与桌面包并跑本地验包，确认后再推送 GitHub 并建 Tag/Release。

---

## 三、新 AGY 会话「指挥 + 外部施工（Gemini 网页端）」协作协议

供新开 AGY 会话直接照抄执行：

1. **开局核查（阶段 0）**：
   - 必读：[AGENTS.md](../AGENTS.md)、[DESIGN.md](../DESIGN.md)、[decisions-task-modes-v2.md](./decisions-task-modes-v2.md)、本计划书；
   - 执行 `git status --short`、`git branch --show-current`，确认切出 `feat/task-modes-v2`（严禁把既有未跟踪证据目录混进提交）。
2. **给 Gemini 网页端投递「单批自包含施工包」**：
   - 每次**只投递 1 个 Batch**，把该 Batch 的「决策约束 + 目标文件当前关键源码片段/行范围 + 精确契约/类型定义 + 验收判据」打包交给外部施工端，要求输出精确局部替换补丁（禁止整文件删改、禁止发明不存在的 RPC/CSS 变量）。
3. **AGY 独立落地、审查与打回铁律**：
   - AGY 把外部施工端产出的改动局部落盘后，**严禁直接交差**，必须独立完成：
     1. 逐行审查 `git diff`（核对是否违背 `DESIGN.md`、`AGENTS.md`、零 DB 迁移、双语零裸中文、旧兼容契约）；
     2. 跑通该 Batch 全部真实测试与业务闭环命令，核验无空壳控件；
     3. 发现任何缺口或假绿，整理具体缺陷清单**打回外部施工端重修**，直到本批全绿。
4. **分批确认与显式 Commit**：
   - 每完成 1 个 Batch，向小村提交「改动文件清单 + 命令原文与实测回显 + 截图（如有）」后**停下等确认**；
   - 获确认后用 `git commit -m "<msg>" -- <本批显式文件路径>` 存档，再用 `git log --oneline -1` 现读核验，再进入下一 Batch。
