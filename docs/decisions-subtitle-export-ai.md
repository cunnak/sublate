# 字幕与烧录视频输出目录选择 + AI 优化/AI 翻译修复 · 决策记录

> 状态：已全部确认（D0–D8）。
> 拷打强度：3 档（细问：检查目标、约束、取舍和默认假设）。记录方式：结论 + 理由。
> 目标版本：`0.3.10`（完成后抬版本号、推送 GitHub 并发布 Release）。

## 已确认决策（D0–D8）

| 编号 | 议题 | 选择 | 结论与理由 |
|---|---|---|---|
| D0 | 拷打强度、决策记录与任务模式 | 3 档（细问）+ 落盘决策记录 + 四子代理独占写权 | 采用 3 档（细问）排查输出路径安全边界、配置持久化、AI 校验与重试契约及前端假开关；主控 Neon 调度四个 Hydrogen 子代理按「后端导出 / 后端 AI / 前端 UI / 测试验收」切分独占写权限，按小阶段验收并经确认后 Git 存档。 |
| D1 | 输出目录选择的覆盖范围 | 字幕页导出 + 设置页全局默认 + 新建任务 `video.export` | 在 `StorageConfig` 新增 `export_dir: str = ""`（落盘 `workbench.json`，不污染共享 `config.yaml`）；「设置 → 存储」提供「默认字幕/烧录导出目录」；字幕页导出面板默认带出全局目录并支持单次点选覆盖与「恢复默认」；新建任务流水线 `video.export` 自动沿用全局默认目录。AI 翻译草稿确认落盘仍保留在项目目录内。 |
| D2 | AI 优化与 AI 翻译整改范围 | P0 全部修复 + P1 体验补齐（不含激进并发） | 修复已知全部 P0 故障并补齐 P1 体验（失败自动重试与二分拆批、导出面板选「原文/已有译文双语」烧录、翻译表单预填默认版式与预览「重译/切语言」、展示失败详情），避免盲目并发引发限流（429）。 |
| D3 | 切片台（`clips`）是否纳入本次输出目录 | 不纳入，保持原样 | 聚焦整片字幕与软/硬烧录导出闭环，不将切片台导出与竖屏队列搅入同一轮改动。 |
| D4 | 多项目共用目录的命名、防覆盖与快照隔离 | A1（项目前缀平铺）+ `unique_path` 自动加序号 + 快照留项目内 | 1. 走项目内默认 `export/` 时保持原文件名（`subtitle.{suffix}.{fmt}`、`{stem}.{height}p.{mode}.mp4`）确保向后兼容；<br>2. 走自定义目录（全局默认或单次手选）时，文件名带清洗后的项目/源文件名作前缀，同名碰撞走 `unique_path` 自动加序号防覆盖；<br>3. 任务防并发内部快照 `@{hash}.ass` 一律写进项目内部 `root/export/`，不污染用户输出目录。 |
| D5 | 默认目录失效行为与安全打开策略 | 报错拦截 + 新增授权接口 `subtitle.reveal_export` | 1. 已配置的全局默认目录或手选目录不存在/不可写时，明确报 `VALIDATION` / `IO` 拦截，绝不静默回退写入项目内目录；<br>2. 保持 `fs.reveal` 白名单不放宽，新增 `subtitle.reveal_export`（只放行 `_allowed_roots()`、`_picked_dirs` 或库内已登记 `subtitle`/`export` 资产路径），支持安全打开外部导出文件夹。 |
| D6 | AI 优化 & AI 翻译核心契约改造 | 4 条全部采用 | 1. `subtitle_optimize` / `_optimize_job` 改走 `_llm_client("refine")`，修复设置页任务模型错位；<br>2. 优化 Prompt 明确「优先向相邻上一行合并、后一行置 `""`、首行不置空」，`check_batch` 累加紧邻被并走空行的字数作防扩写基准，`apply_changes` 补齐首行置空时向下并入下行的兜底；<br>3. 翻译 `MIN_TARGET` 放宽至 `1`（仅拒空串/纯标点），补充长句（≥ 12 字符）原样照抄漏译检测；<br>4. 优化与翻译统一透传 `cfg.llm.max_tokens`、接入 `jsonfix` 数组 JSON 容错修复、针对 `LLM_BAD_RESPONSE`/`LLM_EMPTY` 自动重试 1 次 + 1 层对半拆批抢救（全败聚合为 1 条 `failed`）。 |
| D7 | 设置页假开关与前端缺陷修复 | 真接线 + 修复 `state.qc` 与 toast | 1. `subtitle.optimize = false` 时隐藏字幕编辑器工具栏「AI 优化」「回滚优化」按钮；<br>2. `subtitle.translate.bilingual = false` 时 `subtitle_translation_apply` 只写单语 `subtitle.{lang}.srt`，不写 `subtitle.bilingual.ass`；<br>3. 修复 `applyOpt` / `doRollback` 直接拿数组覆盖 `state.qc` 映射的 Bug，以及 `applyTranslation` 成功 toast 读取 `data.files` / `data.bilingual`。 |
| D8 | 工作区遗留 `docs/screenshots/library-ia/` 处置 | 先单独 commit 入库净空工作区 | 开工前将 `docs/screenshots/library-ia/`（6 张验收截图）单独提交，保证开工前 `git status --porcelain` 干净。 |

## 子代理独占写权限划分（Hydrogen / `flash`）

1. **Agent 1（后端导出与配置）**：`video_workbench/config.py`、`video_workbench/core/task_modes.py`、`video_workbench/app/service.py`（导出与目录授权段，先行修改）。
2. **Agent 2（后端 AI 优化与翻译）**：第 1 步独占 `video_workbench/infra/jsonfix.py`、`video_workbench/core/subtitle_llm.py`、`video_workbench/core/translator.py`、`video_workbench/resources/prompts/subtitle_optimize.md`（与 Agent 1 并行）；第 2 步待 Agent 1 完成后独占修改 `video_workbench/app/service.py`（优化/翻译接线段）。
3. **Agent 3（前端 UI 与 `de-slop`）**：`video_workbench/web/js/pages/settings.js`、`video_workbench/web/js/pages/subtitles.js`、`video_workbench/web/js/mock.js`、`video_workbench/web/css/app.css`。
4. **Agent 4（测试与真浏览器验收）**：`tests/wb/test_subtitle_export_rpc.py`、`tests/wb/test_subtitle_llm.py`、`tests/wb/test_translator.py`、`tests/wb/test_service_translate.py`、新增 UI 验收测试 `tests/wb/test_subtitle_export_ui.py`。
