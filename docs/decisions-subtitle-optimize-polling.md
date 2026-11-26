# 字幕 AI 优化恢复与自动应用 + 全站长任务轮询统一 · 决策记录

> 状态：已确认（D0–D5）。
> 拷打强度：2 档（常规）。记录方式：结论 + 理由。
> 目标版本：`0.3.15`（完成后抬版本号、打包 `VideoWorkbench.exe`、推送 GitHub 并发布 Release）。

## 已确认决策（D0–D5）

| 编号 | 议题 | 选择 | 结论与理由 |
|---|---|---|---|
| D0 | 拷打强度、记录与交付节奏 | 2 档（常规）+ 决策记录 + 分阶段确认存档 + `v0.3.15` Release | 问题根因与影响面已由真实 DB 与源码复核坐实，采用常规拷打明确边界后分阶段落地：每阶段验收并经用户确认后再 `git commit`，全部通过后抬版本 `0.3.14 → 0.3.15`、打包并发布 GitHub Release。 |
| D1 | 字幕页「AI 优化」生效模式（混合 C2） | 结果恢复 + 摘要条/分页明细 + 设置页可选自动应用开关 | 1. 保留「先看后用」默认安全契约，但修复切页/重开/超长任务断连后结果丢失问题：`subtitle.get` 检测未应用的已完成优化任务并在字幕页展示紧凑摘要条（`全部应用` / `查看明细` / `忽略`），明细列表按每页 100 段分页渲染防 3000+ 段卡死 DOM；<br>2. 在 `SubtitleConfig` 新增 `optimize_auto_apply: bool = False`（只写 `workbench.json`，暴露在「设置 → 字幕与翻译」），开启后手动点「AI 优化」跑完直接落库并留 `transcript.prev.json` 快照供一键「回滚优化」。 |
| D2 | 恢复状态持久化与过期保护 | 零 DB 迁移（记在 `wb_job.result_json`）+ 段文本核对 | 利用既有 `repo.job_update(job_id, result=...)` 在 `result` 中记录 `applied_at` / `dismissed_at` / `auto_applied`，避免修改数据库表结构；`subtitle.get` 仅回传轻量 `pending_optimize` 摘要（不随首屏拉 378KB 全量 diff），并比对当前段 `before` 文本统计 `applicable` 与 `stale`（若 `applicable == 0` 则不弹出，兼容历史流水线已应用任务）。 |
| D3 | 长任务轮询超时的全站统一 | 抽取公共轮询器 `WB.poll` 收口全部 9 处旧轮询 | 将 `subtitles.js`（优化/翻译/导出 3 处）与 `clips.js`（候选/交付/主体/文案/导出/批量 6 处）全部迁至 `WB.poll.watchJob`，对齐 `summary.js` / `merge.js` 的阶梯降频策略（12 分钟后转 3 秒间隔，硬上限约 2h40m，超时转非报错的后台运行提示 + `job.any` 事件兜底 + 状态栏复位 + 页面离开清理句柄）。 |
| D4 | 历史未应用任务 `job_c498923c3340` / `job_ec76af1480d0` 处置 | 保留原状，交付后从界面正式入口应用 | 不手动修改用户真实数据库；新版本启动打开对应项目字幕页时，`pending_optimize` 会直接恢复出 3229 段与 297 段改动，由用户通过新 UI 一键应用。 |
| D5 | 版本与打包发布 | 抬至 `0.3.15` 并走完整构建验收与 Release | Stage 3 全量离线测试、Playwright 真后端验收及 `ruff` 通过后，抬版本号 `0.3.14 → 0.3.15`，运行 `scripts/build_wb.py` 与 `scripts/accept_frozen_package.py`，推送并创建 `v0.3.15` GitHub Release。 |

## 执行阶段

- **阶段 1**：决策记录 + 后端配置、恢复摘要、忽略/自动应用 RPC 与流水线适配 → 定向单测 + `ruff` → 用户确认后 Git commit。
- **阶段 2**：前端共享轮询器 `WB.poll`、`subtitles.js` 恢复摘要条/分页明细、`clips.js` 6 处轮询迁移、`settings.js` 开关与 `mock.js` 同步 → `de-slop` 双皮肤真浏览器截图 + `frontend_test.js` → 用户确认后 Git commit。
- **阶段 3**：补充 `frontend_test.js` 与 Playwright 真后端 UI 验收 `tests/wb/test_subtitle_optimize_ui.py` → 全量 `pytest tests/wb -q` + `frontend_test.js` + `ruff` → 用户确认后 Git commit。
- **阶段 4**：抬版本号 `0.3.14 → 0.3.15` → 打包与冻结态验收 → `git push` + `gh release create v0.3.15`。
