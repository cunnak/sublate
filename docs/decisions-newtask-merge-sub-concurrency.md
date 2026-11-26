# 新建任务合并自动识别 + 输出文件夹 + 字幕并发 + 合并自动任务修复 · 决策记录

> 状态：已全部确认（D0–D8）。
> 拷打强度：4 档（深挖：主动寻找风险、遗漏和边界情况）。记录方式：结论 + 理由。
> 目标版本：`0.3.13`（完成后抬版本号、跑打包验收、推送 GitHub 并发布 Release）。

## 已确认决策（D0–D8）

| 编号 | 议题 | 选择 | 结论与理由 |
|---|---|---|---|
| D0 | 强度、记录与交付节奏 | 4 档（深挖）+ 落盘决策记录 + 分阶段确认存档 + `v0.3.13` Release | 全面排查跨模块依赖、安全白名单、并发限流、合并持久化迁移与前端一致性边界；按阶段由 Neon 调度四个 Hydrogen（`flash`）子代理按独占写权落地，每阶段验收并经用户确认后再 Git commit，全量通过后抬版本 `0.3.12 → 0.3.13`、打包并发布 GitHub Release。 |
| D1 | 新建任务「输出文件夹」覆盖范围 | 覆盖 `merge.run` + `video.export`（下载源视频仍走 `media_root`） | 在新建任务页提供输出文件夹选择栏，全链路经 `download.start` / `import.local` / `task_mode.confirm_merge` + `pending` 透传至合并成片与字幕/视频导出；B站下载源视频仍按现有 `media_root` 与目录模板管理，不破坏素材库结构。 |
| D2 | 输出文件夹交互、留空回退与生命周期 | 只读框 +「选择文件夹 / 恢复默认」、各自保持原默认、会话内提交后保留 | 沿用字幕页一致的安全控件（只读展示 + `fs.pick(kind="dir")` + 恢复默认），仅本次覆盖、不改全局设置；留空时各自沿用既有默认（`video.export` 走 `storage.export_dir` → `<项目>/export/`；`merge.run` 走 `<首个源视频父目录>/merge/`）；提交后在新建任务页会话内保留，切页/重开或点「恢复默认」清空。 |
| D3 | 新建任务合并自动识别 `auto` 模式 | 前后端统一支持 `auto`（自动识别 / 快速拼接 / 精确重编码） | `merge_start(mode="auto")` 根据 `preflight.can_quick` 自动决策：一致走 `quick`（运行期遇隐性时间戳问题仍自动降级 `precise`），不一致直接走 `precise` 不抛 `CONFLICT`；缺失或无视频流损坏片段即使在 `auto` 下仍阻断报错，绝不静默丢段；独立合并页 `merge.js` 保持原样。 |
| D4 | 既有模式与预设全改 `auto` | 内置与既有自定义模式的 `merge.run` 全部迁为 `auto` | 内置 `merge_full`、编排器新加 `merge.run` 及用户 `workbench.json` 里已保存自定义模式中的 `merge.run` 统一迁为 `"auto"`；迁移由 `app.task_modes_merge_auto_migrated` 控制，遵守 `load()` 零静默写盘铁律（首次加载内存生效，下次显式保存落盘；此后用户主动改选 `quick`/`precise` 保存不再被覆盖）。 |
| D5 | 新建任务合并实时预检 | 加入 ≥2 段防抖调 `merge.preflight` 并展示判定结论 | 在新建任务待合并片段清单卡片中，片段 ≥2 段时防抖调用 `merge.preflight`，紧凑一行展示当前判定结论（将自动快速拼接 / 将自动精确重编码及差异原因），缺失或坏片段当场标红提示。 |
| D6 | 字幕 AI 优化与翻译并发配置 | `SubtitleConfig.concurrency = 3`（范围 `1–8`，设置页暴露，优化/翻译共用） | 只落 `workbench.json`（零 DB 迁移），在「设置 → 字幕与翻译」提供「AI 批处理并发数」；保持既有 `batch_size`（优化 30 / 翻译 10）不变，不碰逐字节锁定的总结核心。 |
| D7 | 线程安全、429 自适应降速与取消 | `ChatClient` 加锁 + 公共并发调度器（429 冷却降半至 1、任务内不回升） | `ChatClient` 的 `_session_id` 与 token 计数加锁；任一批次 429 触发全局冷却（3s → 6s → 12s）并将本任务有效并发减半至最低 1（任务内不回升），冷却后最多重入 2 次并写日志；保留坏 JSON 重试 1 次与 1 层对半拆批；结果按原批号严格排序；取消后立即停派新批且丢弃在飞回包不写库。 |
| D8 | 第 1 步合并完成后不触发自动任务 Bug | 三处闭环修复 + 留空成片自动命名 | 1. `task_modes._extract_project_ids` 补齐 `"imported"` 与 `"skipped"` 兜底；<br>2. `newtask.js` 订阅 `task_mode.pending_merges` / `task_mode.waiting_merge` 实时刷新待合并卡片；<br>3. `confirmMerge()` 按 `merge.run` 索引切片 `post_steps` 防中间合并重跑前置；<br>4. 留空合并标题交由 `merger.output_name()` 生成并作为立项标题，补真实 `_finish_merge` 集成回归测试。 |

## 子代理独占写权限划分（Hydrogen / `flash`）

1. **Hydrogen-1（后端 AI 并发与配置）**：`video_workbench/config.py`、`video_workbench/infra/llm.py`、`video_workbench/core/subtitle_concurrency.py`、`video_workbench/core/subtitle_llm.py`、`video_workbench/core/translator.py`。
2. **Hydrogen-2（后端合并 `auto`、流水线 Bug 修复与透传）**：`video_workbench/core/task_modes.py`、`video_workbench/app/service.py`（及 `tests/wb/test_task_modes.py` 两处默认值同步）。
3. **Hydrogen-3（前端 UI 与 `de-slop`）**：`video_workbench/web/js/pages/newtask.js`、`video_workbench/web/js/pages/settings.js`、`video_workbench/web/js/mock.js`、`video_workbench/web/css/app.css`。
4. **Hydrogen-4（测试与真浏览器验收 `prove-it`）**：`tests/wb/test_task_modes.py`、`tests/wb/test_merge_precise.py`、`tests/wb/test_subtitle_llm.py`、`tests/wb/test_translator.py`、`tests/wb/test_config.py`、新增 `tests/wb/test_newtask_merge_outdir_ui.py`。

## 执行阶段与交付门禁

- **阶段 1**：后端核心与配置（Hydrogen-1 + Hydrogen-2）→ 定向单测 + `ruff` → 用户确认后 Git commit。
- **阶段 2**：前端 UI 与 `mock.js`（Hydrogen-3）→ `de-slop` 检查与双皮肤真浏览器截图 → 用户确认后 Git commit。
- **阶段 3**：全量离线回归与 Playwright 真浏览器 `prove-it` 验收（Hydrogen-4）→ 用户确认后 Git commit。
- **阶段 4**：抬版本号 `0.3.12 → 0.3.13` → `scripts/build_wb.py` + `scripts/accept_frozen_package.py` → `git push` + `gh release create v0.3.13`。
