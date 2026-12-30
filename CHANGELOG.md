# Changelog

All notable changes to **Sublate** *(formerly VideoWorkbench)* are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.8.0] - 2026-12-30

「红队整改六批（R1–R6）与 v1.8.0 发布准备」版本：收口安全信任边界、进程租约与并发、更新器与媒体管线、处理模式与章节、桌面前端竞态五批缺陷，并补齐 CI／lint／打包门禁与文档同步。

### Changed

- **R6 — 打包规格同步（`video_workbench.spec`, `video_workbench_sidecar.spec`）**：主程序 spec 的 `hiddenimports` 与 `video_workbench_sidecar.spec` 对齐（补 `video_workbench.app.sidecar`、`video_workbench.app.service`、`video_workbench.config`、ASR worker / CrispASR 引擎链与 `video_workbench.mcp_server` 等），`excludes` 补齐 `sherpa_onnx` / `tokenizers` / `torch` / `torchaudio` / `av`；两份 spec 并列入 R1–R5 新增子模块的兜底条目。`check_file_sizes.py` 的 `SOURCE_EXTS` 纳入 `.cjs`。
- **R6 — CI / Lint 门禁**：`ruff.toml` 删除 `tests/w?` 整目录 exclude（`tests/wb` 全量纳入扫描，227 个文件），唯一豁免改为 `[lint.per-file-ignores]` 的 `tests/wb/test_summary_retired_roles.py: E402`，并清掉 `tests/wb` 里 11 处既有 lint 错；`ci.yml` 新增 `node scripts/verify-pure-logic.mjs` 与 `node tests/wb/frontend_test.js`（jsdom）两道门禁；`build-windows.yml` 的桌面前端门禁从只跑 `typecheck` 扩为 `typecheck` / `npm test` / `test:m2` / `test:contracts` / `verify-pure-logic` 全跑。
- **R6 — 文档对齐**：`docs/architecture.md` 第 3 条不变量改为单一配置 owner（只写 `~/.video-workbench/workbench.json`，绝不触碰 `~/.bili-scribe/` 或 `config.yaml`），RPC 基线 150 → 183，窗口示意改 `Sublate.exe`；`AGENTS.md` 同步 RPC 数与 `.cjs`；`README.md` / `README.zh-CN.md` / `SECURITY.md` / `CONTRIBUTING.md` / `docs/development.md` 的 `faster-whisper` 与旧 ruff 读数同步为 CrispASR 与当前实测；`scripts/file_size_baseline.txt` 执行 `--tighten`（23 条下调、2 条剪枝）。
- **R2 — fast-pytest 解耦**：`desktop.py` 延迟 import `webview`；`tests/wb/test_summary_retired_roles.py` 在无 playwright 时优雅跳过采集。
- **版本号**：`video_workbench/__init__.py`、`desktop/package.json`、`desktop/package-lock.json` 由 `1.7.6` → `1.8.0`。

### Fixed

- **R1 — 安全信任边界**：`export.queue` 不再透传 `params.args`，`FFmpeg.run` 增加可执行文件校验与输出边界；`wb:shell:open-path` 等 IPC 加 allowlist 与非可执行扩展名白名单（拒绝 UNC/设备路径）；MCP `ingest_video` / `download.start` 的 `source_url` 加 HTTPS＋域名白名单、downloader 加 `--`；`bbdown_installer` / `crispasr_runtime` 修 Zip-Slip、重定向校验、大小/成员上限与 BadZipFile；`llm.py` 移除 FileHandler/FTPHandler/DataHandler 并限 `http(s)`、限制重定向与响应体；`WorkbenchConfig.save()` 与 `_picked_dirs` 加锁并改用唯一临时文件；`wb-media://` 收紧到 `cache_root/proxies` 与媒体扩展白名单并迁移/清理 `cookies.bili.txt`；sidecar 断连≠退出（`WaitForSingleObject`）并上前端退出横幅；Electron 加 `will-navigate` / `setWindowOpenHandler` 与安全 `href`；`config.validate` 禁止 `~/.bili-scribe/` 与盘根、`settings.put` 限可信目录；`public_view` 脱敏 `extra_headers`/`proxy`，Named Pipe 加 `PIPE_REJECT_REMOTE_CLIENTS` / `FILE_FLAG_FIRST_PIPE_INSTANCE` / `WB_SIDECAR_TOKEN` 与当前用户 NTFS ACL，updater 限官方 host；`picked_dirs` `//?/` 归一、`is_within` 用 `commonpath`+`realpath` 并先 allowlist 后 stat；日志脱敏凭据；`onboard` / `bili.auth.status` 完全离线并在 SECURITY/README 披露更新检查。
- **R2 — 租约与并发**：`wb_job` / `wb_merge` 加 `owner_pid` 租约与 PID 存活探针、`_sweep_tmp` 按 `job_id` 限定，MCP 跳过全局恢复；`JobManager.submit` 预注册 `_cancel` 并在取消/关闭时立即 kill，`EventBus.cancel_pending`、`set_sink` 加锁、SQLite `BEGIN IMMEDIATE` 事务覆盖 4 处写入。
- **R3 — 更新器与媒体管线**：`updater.ts` 把响应头超时与按块重置的流空闲超时分离；`batch_worker` 透传 `backend`、`download_worker` 读实时 `cfg.backend`、`reframe.py` 修 `CAP_PROP_POS_MSEC`/`_smooth_chunk`；`exporter.build_args` 快速重编带上 `burned`、`merge_precise` 的 `timed_out` 与 `anullsrc` 的 `-t` 修复；`quality_guard` 修 `qn=116`、±3% 容差、竖屏格式选择与登录过期归因，并先在隔离临时目录重下再原子 `os.replace`；FFmpeg 取消检查与 `ExportQueue` 取消贯到底层、transcriber 排干 stderr 并可取消原子抽音、downloader 非阻塞取消、代理临时文件原子化；Premiere XMEML 的 `<duration>`/`<format>` 与 FCPXML 23.976 `NDF` 修正。
- **R4 — 模式与章节**：`job.clear`/`job.delete` 保护活跃 `download.batch` 子任务并补 SQL 活跃检查；`step.rerun` 在 `batch_total > 1` 时整批重派并发后重放 `subtitle.*_apply`；`whole_chapters` 改为真正单趟 `[0, duration_ms]` + `chapter_scope="project"` + `whole_<pid>` 虚拟 ID；`clip_longform_balance` 修相对毫秒/绝对秒、孤立章节归并；`_run_batch_isolated` 明确部分失败语义、<2 段合并失败、持久化 `clip.review` 选中 ID 与每次 `_collections_done`。
- **R5 — 桌面前端**：`PublishPage` 的 `useEffect` 移到提前 return 前（修 hook 次序崩溃）；`SubtitleTablePanel` 加 `loadSeqRef`/`projectIdRef`/`rawOwnerProjectIdRef` 防跨项目串写；`useVirtualWindow` 改连续段 spacer 并修 `TimelinePanel` 的 `clampTime`/候选序号/playhead；`JobsPanel` 隐藏 `retrySoftwareSupported` 并加 tombstone/单调守卫，`statusbar-jobs` 稳定批处理分母、`use-panel-activity` 折叠加数去抖、`jobs-logic` 的 `EXPORT_PREFIXES` 排序；`SummaryPage`/Publish/Clip/ClipChapterTextCard 跨项目守卫并清 `watchedJobs`；`ipc-contract` 补齐 5 方法/5 参数/2 事件与 `err.TRANSCRIBE_ENGINE` 等 23 条 i18n；`SubtitlePage` 自动保存错误提示/撤销/键位，`CapturePage` 监听 `job.deleted`。

## [1.7.6] - 2026-12-29

「10 项用户缺陷全量修复（B1–B4）与发布台双栏精修」版本：覆盖更新检查 403/429 网页回退、外置输出目录持久化、任务中心「进行中」标签与删除/清空/单步重跑、状态栏与步骤文案本地化、批处理导出进度聚合、处理模式「整片带章」导出、≤10 章全片均衡覆盖以及发布门禁确认卡与双栏视觉精修。

### Added

- **B2a — 任务中心「进行中」标签、历史删除/清空与单步重跑（`video_workbench/infra/repo_jobs.py`, `video_workbench/app/handlers/app_settings.py`, `video_workbench/app/handlers/task_modes.py`, `video_workbench/core/modes/coord_step_dispatch.py`, `video_workbench/core/modes/coord_step_rerun.py`, `desktop/shared/ipc-contract.ts`, `desktop/shared/ipc-contract-extra.ts`, `desktop/src/panels/JobsPanel.tsx`, `desktop/src/panels/jobs/JobsClearMenu.tsx`, `desktop/src/panels/jobs/jobs-helpers.ts`, `desktop/src/panels/jobs/jobs-status.ts`, `desktop/src/panels/queue-menu.ts`, `tests/wb/rpc_baseline.txt`, `tests/wb/test_jobs_delete_and_step_rerun.py`, `tests/wb/test_b2a_review_regressions.py`, `desktop/tests/unit/jobs-b2a.test.mjs`）**：
  - 在任务中心 `全部` 后新增 `进行中`（`active`）标签，将 `导出` 移入「更多」以维持 340px 单行顶栏，并沿用流水线折叠与单批去重口径筛选运行中/排队中（含 `waiting_merge`、`waiting_review`）任务。
  - 新增 `job.delete`（删除单条终态任务，删 `pipeline.run` 时连带清理子任务记录，拒绝进行中任务且绝不删除媒体文件）与 `job.clear`（按状态范围批量清理终态任务），并同步 IPC 契约、RPC 基线、右键菜单与清空菜单组件。
  - 新增已完成任务与流水线步骤的单步重跑入口；`inherit()` 保留原 `job_id`，并新增 `task_mode.step.rerun` RPC 支持重跑可执行的 `skipped`/未挂账步骤（拒绝 `clip.review`/`merge.run` 人工闸门与活跃流水线，绝不自动续跑下游）。
- **B3 — 处理模式「整片带章」导出（`video_workbench/core/modes/specs_clip.py`, `video_workbench/core/modes/coord_export.py`, `video_workbench/core/modes/coord_step_dispatch.py`, `desktop/src/pages/capture/ClipExportField.tsx`, `desktop/src/pages/capture/ClipExportStepForm.tsx`, `desktop/src/pages/capture/param-field.tsx`, `desktop/src/i18n/catalog-labels.ts`, `desktop/src/i18n/param-labels.ts`, `tests/wb/test_mode_whole_chapters.py`, `desktop/tests/unit/whole-chapters.test.mjs`）**：
  - 在 `clip.export` 的 `output_mode` 新增 `whole_chapters`（整片带章）选项；`coord_export.py` 直接调用 `service.clip_export_merged(..., candidate_ids=None, write_chapters=True)` 导出带章节元数据的整片成片，不再混入高光切片；同步前端模式配置表单与中英双语标签。
- **B4 — 发布门禁确认卡交互引导与发布记录独立分区（`desktop/src/pages/publish/PublishGateSection.tsx`, `desktop/src/pages/publish/PublishRecordsSection.tsx`, `desktop/src/pages/publish/gate-logic.ts`, `desktop/src/components/ui/Toolbar.tsx`, `desktop/tests/unit/publish-gate.test.mjs`）**：
  - 拆分独立的发布门禁逻辑、门禁确认卡与发布记录表格组件；顶部阻塞提示可点击并滚动高亮待处理控件，已通过门禁默认折叠置于待办项下方，去重重复的 `confirmed` 阻塞文案。

### Changed

- **B4 — 发布台双栏独立纵排与视觉层级精修（`desktop/src/pages/PublishPage.tsx`, `desktop/src/pages/publish/PublishGateSection.tsx`, `desktop/src/pages/publish/PublishRecordsSection.tsx`, `desktop/src/styles/business-pages.css`, `desktop/src/styles/pages/08-summary-publish-polish.css`, `desktop/src/styles/pages/13-publish-gate-polish.css`, `desktop/src/i18n/zh-CN.ts`, `desktop/src/i18n/en-US.ts`, `desktop/src/i18n/en-US-pages.ts`）**：
  - 拆分独立样式 `13-publish-gate-polish.css`（全量复用 `tokens.css` 语义色值），采用双栏独立纵排对齐（左栏稿件编辑 + 草稿，右栏紧凑 4 项门禁确认卡 + 发布记录表），消除门禁卡下方留白并对齐两栏底部。
  - 发布记录表采用固定列宽单行防溢出排布，状态列改为平铺色点 + 文本，仅对可用操作渲染按钮（无链接不显示「打开视频」，未发布/失败行不显示「撤回」），并更新对应中英文案与单测断言。

### Fixed

- **B1 — 更新检查 GitHub API 403/429 网页回退（`desktop/electron/updater-release.ts`, `desktop/electron/updater.ts`, `desktop/electron/i18n.ts`, `desktop/tests/unit/updater-release.test.mjs`）**：
  - 抽离发布探测模块 `updater-release.ts`：优先请求 `api.github.com/repos/cunnak/sublate/releases/latest`，遇 HTTP `403`/`429` 自动回退至 GitHub 网页版 Release 重定向与 `expanded_assets` HTML 解析。
  - 回退下载强制校验 HTTPS + GitHub 官方域名白名单与 `SHA256SUMS.txt`，并细化限流错误提示与双路径失败/非法域名拒绝单测。
- **B1 — 外置输出目录跨重启持久化与可信恢复（`video_workbench/infra/picked_dirs.py`, `video_workbench/config.py`, `video_workbench/app/handlers/app_diagnostics.py`, `video_workbench/app/handlers/app_settings.py`, `video_workbench/app/handlers/download.py`, `video_workbench/app/handlers/subtitle_export.py`, `video_workbench/app/handlers/summary_export.py`, `video_workbench/app/handlers/task_modes.py`, `video_workbench/core/modes/coord_restore.py`, `video_workbench/core/modes/coord_resume.py`, `video_workbench/app/service.py`, `tests/wb/test_picked_dirs_persistence.py`）**：
  - 通过唯一配置源 `~/.video-workbench/workbench.json` 持久化系统弹窗选中的外部目录（上限 32 条规范化绝对路径），启动时自动回载至 `service._picked_dirs` 并安全忽略失效条目。
  - 在 `resume_pipeline`、`restore_waiting_reviews` 与 `job_retry` 中重新登记已落盘且通过绝对路径/非设备路径/目录存在性校验的 `payload.out_dir`，同时维持未授权任意路径拒绝（`VALIDATION`）。
- **B2b — 状态栏与步骤状态裸英文文案本地化（`desktop/src/components/StatusBar.tsx`, `desktop/src/components/statusbar-jobs.ts`, `desktop/src/i18n/semantics.ts`, `desktop/src/i18n/zh-CN.ts`, `desktop/src/i18n/en-US.ts`, `desktop/src/panels/jobs/job-labels.ts`, `desktop/src/panels/jobs/job-events.ts`, `video_workbench/app/handlers/subtitle_optimize_split.py`, `tests/wb/test_batch_progress_and_stage_i18n.py`, `desktop/tests/unit/statusbar-batch.test.mjs`）**：
  - `StatusBar` 保留 `type` 与 `target_title`，缺失标题时回退至 `t(jobKindKey(lead.type))` 而非原始 `clip.export` 等键名；补全 `statusbar.progress.eta*` 中文翻译与 `no_word_timestamps` 等裸英文步骤备注本地化。
- **B2b — 批处理导出进度聚合与状态栏去重（`video_workbench/core/modes/coord_clip.py`, `video_workbench/core/modes/coord_export.py`, `video_workbench/core/modes/coord_runner.py`, `video_workbench/core/modes/coord_stages.py`, `video_workbench/core/modes/coord_step_rerun.py`, `video_workbench/core/modes/slots.py`, `video_workbench/core/modes/tracker.py`, `video_workbench/core/modes/tracker_state.py`, `video_workbench/core/task_modes.py`, `desktop/src/panels/jobs-logic.ts`, `desktop/src/panels/jobs/PipelineCard.tsx`, `desktop/src/components/statusbar-jobs.ts`, `tests/wb/test_batch_progress_and_stage_i18n.py`, `desktop/tests/unit/statusbar-batch.test.mjs`）**：
  - 在批处理隔离执行与 `PipelineRunTracker` 中按 `(completed + current_progress) / total` 聚合进度并输出 `第 k/N 条` 阶段文本，登记全部批处理子任务 ID；防止前端 `applyChildToParent` 用单子项进度覆盖聚合进度。
  - 状态栏按折叠子任务去重并稳定汇总批处理进度，优先以 `running` 任务作为主标签显示；对齐多任务单步重跑阶段序号断言为 1-based 批处理索引（`tests/wb/test_b2a_review_regressions.py`）。
- **B3 — 长视频分章 ≤10 章全片均衡覆盖（`video_workbench/core/clip_longform.py`, `video_workbench/core/clip_longform_balance.py`, `tests/wb/test_clip_longform_balance.py`）**：
  - 拆分均衡模块 `clip_longform_balance.py`：修复 `_group_sections` 孤立小节归并策略，将连续遗漏小节拆分为受控候选章节而非堆积至末章，并在 REDUCE 后增加确定性均衡兜底，确保新分析结果在 ≤10 章上限内均匀覆盖整片时长，且不改动只读章节文本接口。

## [1.7.5] - 2026-12-26

「音画同步全链路修复」版本：根治 FLV 等录播源合并接缝 PTS 坍缩导致的累计音画漂移，统一 20ms 硬裁重同步滤镜，并全链路覆盖导出、合并、转录、波形、视觉精析与独立硬字幕烧录。

### Fixed

- **合并清单双口径修正，杜绝粗略容器头时长压塌接缝（`video_workbench/app/service.py`, `video_workbench/infra/ffmpeg.py`, `docs/decisions-av-sync-and-merge-timestamps.md`, `tests/wb/test_merge_quick.py`, `tests/wb/test_merge_segment_commands.py`）**：
  - 快速拼接（`quick`）不再向 concat 清单写入 `duration` 行，避免 FLV 等录播源整秒截断的 `onMetaData.duration` 强行前移下一段起点并造成 1-tick PTS 坍缩簇。
  - 规范化拼接（`precise` / `segment`）改为现测规范化后 `.ts` 分段的 `format.duration` 写入清单；任一段探测失败则整份退回不写 `duration` 行，绝不猜值。
- **统一音频 PTS 重同步滤镜（20ms 硬裁）（`video_workbench/core/audio_mix.py`, `video_workbench/core/exporter.py`, `video_workbench/core/merger.py`, `tests/wb/test_audio_mix.py`）**：
  - 在 `audio_mix.resync_filter()` 统一收口 `aresample=<sr>:async=1:min_hard_comp=0.02:first_pts=0`：20ms 内无感微调、超 20ms 立即硬裁/补静音，避免大 `async` 软拉伸引起变速变调。
  - 接入导出器 `exporter.build_args()`（含 `filter_complex` 音频链与 `-af` 路径）与合并器 `merger.precise_plan()` / `segment_audio_filter()`。
- **全链路补齐 ASR、波形、视觉精析与独立硬字幕烧录重同步（`video_workbench/infra/ffmpeg.py`, `video_workbench/workers/asr_worker.py`, `video_workbench/core/waveform.py`, `video_workbench/core/clip_refine.py`, `tests/wb/test_audio_mix.py`, `tests/wb/test_ffmpeg_probe.py`, `tests/wb/test_media_guardrails.py`, `tests/wb/test_phase2_s1_pyav_and_config.py`, `tests/wb/test_waveform_b3.py`）**：
  - 为 `FFmpeg.normalize_audio`、`asr_worker._normalize_with_ffmpeg`、`waveform.read_peaks` 与 `clip_refine` 音频解码统一接入 `resync_filter()`，防止脏时间戳/PTS 坍缩簇导致转录字幕、波形与视频时间轴脱节。
  - `FFmpeg.burn_subtitle()` 改用 `-map 0:v:0 -map 0:a?` 并将音频同步重编码为 48kHz 192k AAC + `resync_filter(48000)`，替代原 `-c:a copy`，避免独立硬字幕烧录后音画错位。

## [1.7.4] - 2026-12-26

「全面盲审修复（B1–B3）与合并流水线续跑」版本：完成三轮跨端稳定性/隔离/界面/i18n 盲审加固，修复从合并发起的流水线在合并成功后无法续跑后续步骤的问题，并将任务中心反馈条置顶固定。

### Fixed

- **合并发起的流水线续跑与任务中心反馈条置顶（`video_workbench/core/task_modes.py`, `desktop/src/panels/JobsPanel.tsx`, `desktop/src/styles/context-menu.css`, `tests/wb/test_pipeline_run_e2e.py`, `desktop/tests/unit/unit-checks.mjs`）**：
  - 允许 `source_kind == "merge"` 且合并已产出成片、仍有后续步骤的流水线直接从失败/中断处续跑后续步骤，`resumed_projects` 回填成片项目号。
  - 若合并尚未产出成片或已无剩余步骤，返回明确的 `CONFLICT` 提示而非误导性的 `NOT_FOUND`。
  - 将 `JobsPanel` 反馈条移至 `.wb-panel__body` 滚动区之外的固定槽位，避免长任务列表将其顶出视口。
- **Blindfix B3 — 历史弹窗、时间轴标尺与全栈加固（`desktop/src/panels/HistoryPanel.tsx`, `desktop/src/panels/timeline-ruler.ts`, `desktop/electron/updater.ts`, `desktop/electron/shell-ipc.ts`, `desktop/electron/media-protocol.ts`, `desktop/electron/job-object.ps1`, `video_workbench/app/service.py`, `video_workbench/workers/asr_worker.py` 等）**：
  - 修复历史弹窗、时间轴标尺刻度与项目切换上下文同步问题。
  - 补齐模式参数标签（`param-labels.ts`）、合并提示（`merge-notices.ts`）与发布页中英双语 i18n，加固更新器、媒体协议、Job Object 与后端 worker 边界。
- **Blindfix B2 — 1100px 窄屏布局、展厅对比度、快捷键/IME 与运行时 i18n（`desktop/src/keymap/engine.ts`, `desktop/src/i18n/catalog-labels.ts`, `desktop/src/i18n/semantics.ts`, `desktop/src/styles/tokens.css`, `desktop/src/pages/*`, `video_workbench/app/jobs.py` 等）**：
  - 优化 1100px 视口下的采集、切片、发布、摘要等页面排版与展厅主题对比度，修正输入法组合态下的快捷键拦截与运行时 i18n 语义映射。
- **Blindfix B1 — 跨项目状态隔离、字幕导出路径、更新背压与弹窗动作（`desktop/src/history/store.tsx`, `desktop/src/pages/SubtitlePage.tsx`, `desktop/src/pages/ClipPage.tsx`, `desktop/src/pages/settings/styles/StylesEditor.tsx`, `desktop/electron/updater.ts`, `desktop/electron/popout-windows.ts`, `desktop/src/recovery/auto-save.ts`, `video_workbench/app/service.py` 等）**：
  - 隔离跨项目历史与自动保存状态，修复字幕导出路径、更新器下载背压与独立弹窗动作链路。

## [1.7.3] - 2026-12-26

「切片 HUD 序号、合并大章、B 站十章规范与视觉精析 v2」版本：对齐 HUD 首卡 `01` 与空降章节、展平合并大章树并保留去水区间、落地 B 站 ≤10 章全链路规范与一键合并，重构视觉精析 v2（动作型输出、整片版式缓存避让与本地帧差/清晰度门控），并同步动态采集主按钮文案。

### Added

- **B 站 ≤10 章全链路规范与一键合并（`video_workbench/core/chapters_export.py`, `video_workbench/core/clip_longform.py`, `video_workbench/resources/prompts/clip_chapters.md`, `video_workbench/resources/prompts/clip_candidates.md`, `video_workbench/app/service.py`, `desktop/shared/ipc-contract.ts`, `desktop/src/pages/clip/ClipChapterTextCard.tsx`, `desktop/src/pages/ClipPage.tsx`, `desktop/src/pages/clip/clip-logic.ts`）**：
  - 在分章 Prompt 与 REDUCE 阶段增加确定性上限兜底，避免源头产出超出 B 站 10 章限制的章节结构；`chapters_export.py` 新增超限校验（绝不静默丢弃第 11 章及之后内容）。
  - 新增 `clip.chapters.compact` RPC，前端 `ClipChapterTextCard` 超限时显示红标告警并提供一键合并相邻短章至 ≤10 章，同时保留合并说明（`compactNote`）与刷新联动。
- **视觉精析 v2：动作型输出、整片版式感知缓存与本地门控（`video_workbench/core/clip_refine.py`, `video_workbench/core/cover.py`, `video_workbench/core/copywriter.py`, `video_workbench/resources/prompts/clip_refine.md`, `video_workbench/app/service.py`, `video_workbench/infra/repo.py`, `desktop/shared/ipc-contract.ts`, `desktop/src/pages/ClipPage.tsx`, `desktop/src/pages/clip/ChapterTreeList.tsx`, `desktop/src/pages/clip/ClipHudSection.tsx`, `desktop/src/pages/clip/clip-logic.ts`）**：
  - 新增 `clip.visual.layout` RPC 与项目根 `visual_layout.json` 整片版式缓存，自动识别固定水印/原生字幕/遮挡区域并用于 HUD 与硬字幕默认避让（用户手动调整始终优先）。
  - 引入本地帧差/清晰度轻量门控，纯固定口播段跳过无效 VLM 复核并落盘状态标记，画面切换段抽取清晰稳定帧，精析完成后自动清理临时目录。
  - 输出动作型结果并打通消费闭环：封面推荐（`best_cover_ms`）接入 `cover.py`、画面实体词与摘要接入检查器展示、切片文案与空降副标题兜底，并补齐高光精析入口与 ≤16 字标题保护。

### Changed

- **新建采集与 Dock 主按钮随处理模式动态切换（`desktop/src/pages/CapturePage.tsx`, `desktop/src/panels/CaptureSourcesPanel.tsx`, `desktop/src/i18n/zh-CN.ts`, `desktop/src/i18n/en-US.ts`）**：
  - 选中处理模式后，链接采集主按钮动态切换为「下载并处理」、本地导入切换为「导入并处理」，结果反馈文案与中英双语同步对齐；未选模式保持原「开始下载 / 导入素材库」。
- **MP4 章节元数据与 HUD 统一使用子小节口径（`video_workbench/app/service.py`）**：
  - 切片 HUD 事件与 MP4 章节元数据对齐 `prefer_children=True`，有子小节的大章只输出子小节条目，与 B 站空降简介严格同源。

### Fixed

- **修复切片 HUD 首卡跳过 `01` 与合并大章丢小节/吞水段/选区竞态（`video_workbench/app/service.py`, `desktop/src/pages/ClipPage.tsx`, `desktop/src/pages/clip/ClipChapterTextCard.tsx`）**：
  - 修复大章与首子小节同处 `00:00` 导致 HUD 首卡 `01` 被吞、从 `02` 起跳的问题。
  - 合并带子小节的大章时展平子小节以维持严格 2 级树（不再产生导致丢孙节点的 3 级结构），保留原有有效去水 `ranges` 区间；临时合并空降/导出自动展开子小节。
  - 修复合并后前端等待 `reload()` 前被旧 `candidates` 回退覆盖选区的竞态、`ClipChapterTextCard` 监听变更自动刷新以及 `clip_chapters_text` 返回 `candidate_ids` 的字段笔误。

## [1.7.2] - 2026-12-24

「UI 历史债清零与交互体验精修（Route B）」版本：封装全站刷新动效防复发原语、清零 6 项既有 UI/交互历史债与两轮空白盲审发现的细节缺陷，统一三皮肤规范与动效单一属性。

### Added

- **全站刷新按钮防复发原语与静态守卫（`desktop/src/components/ui/RefreshButton.tsx`, `desktop/src/components/ui/index.ts`, `desktop/src/pages/business-shared.tsx`, `desktop/tests/unit/unit-checks.mjs`）**：
  - 新增共享 `<RefreshButton>` 组件（内置 `useRefreshSpin`、旋转图标、禁用旋转态清晰度 `:has(.wb-refresh-spin)` 与 `spin=false` 防误转分流），`useAsyncData.reload()` 升级为返回 `Promise<void>` 以便慢请求持续旋转直至完成。
  - 在 `unit-checks.mjs` 新增全站 `.tsx` 刷新动画静态守卫，拦截空壳 hook 与漏接旋转动画的新增按钮。
- **模式配置弹窗未保存关闭二次确认（`desktop/src/pages/capture/ModeConfigDialog.tsx`, `desktop/src/pages/CapturePage.tsx`, `desktop/src/pages/capture-logic.ts`）**：
  - 编辑态存在未保存改动时点击 `×` / ESC / 遮罩关闭弹出单行三选一确认层：「继续编辑 / 保留为临时流程 / 放弃改动（危险态回退源模式）」；新建态草稿非空关闭仅展示「继续编辑 / 放弃改动」，保存/另存为成功后自动关窗。
- **设置项统一分组容器 `.styles__group`（`desktop/src/pages/settings/SettingsPage.tsx`, `desktop/src/styles/business-pages.css`, `desktop/src/styles/tokens.css`）**：
  - 将「外观」与「下载与网络」同类设置项合并进统一分组容器并以 `1px solid var(--line)` 内分隔（严格对齐 `DESIGN.md §2`），收紧纵高使「保存下载设置」落入首屏；增强 `exhibition` 与浅色 `system` 皮肤边框/输入框层次。

### Fixed

- **修复全站 3 处刷新键无动画缺陷与动效冗余（`desktop/src/components/BiliAccountCard.tsx`, `desktop/src/pages/SubtitlePage.tsx`, `desktop/src/pages/OnboardPage.tsx`, `desktop/src/system/desktop-prefs.ts`, `desktop/src/styles/motion.css`）**：
  - B 站账号卡片「刷新状态」与「刷新二维码」接入 `<RefreshButton>`；补齐字幕台 2 处 `subtitle-refresh` 与首启向导 `onboard-retry` 遗漏的 `refreshSpin.trigger(...)` 调用。
  - 减弱动效唯一权威属性收口为 `data-motion="reduced"`（移除冗余 `data-reduce-motion` 双写），4 份重复旋转动画合并为单一 `@keyframes wb-rotate-360`。
- **修复任务中心抽屉 Tab 折行、溢出与层级失衡（`desktop/src/panels/JobsPanel.tsx`, `desktop/src/panels/jobs-logic.ts`, `desktop/src/panels/jobs/PipelineCard.tsx`）**：
  - 340px 抽屉顶部收口为 4 项高频 Tab（全部/下载/切片/导出）+「更多」Popover（支持选中回显）+ 右侧固定刷新图标键，中英双语均单行零裁切；多集流水线父卡头去重为「模式名 · 共 N 个项目」；步骤内「去切片台挑选」降级为次级强调描边按钮。
- **修复切片台跨项目片长滞留、高光 16 字误报与导出/时间码细节（`desktop/src/pages/ClipPage.tsx`, `desktop/src/pages/clip/clip-logic.ts`, `desktop/src/pages/clip/BgmControls.tsx`, `desktop/src/panels/NleDeliveryPanel.tsx`, `desktop/src/panels/TimelinePanel.tsx`）**：
  - `useAsyncData` 按 `deps` 同步隔离旧项目载荷，杜绝跨项目切入切片台残留上一项目片长；16 字 B 站章节上限红字仅作用于 `kind === "segment"`；挑片工作条激活时收敛下方重复多选计数。
  - 非 9:16 竖屏构图收窄为 29px 紧凑单行提示；NLE 全列表仅保留 1 枚主「推荐」徽标；精简文件名 placeholder 为「留空自动命名 .mp4」，清除 BGM 改为 `secondary` 描边按钮；源片总长统一 `mm:ss`，`fps <= 0` 时隐藏 `0 fps` 并禁用帧微调；时间轴最右端刻度右对齐防裁切，弱化「吸附」按钮视觉权重。
- **修复跨页视觉与交互细节（`desktop/src/components/VideoPlayer.tsx`, `desktop/src/components/WaitingReviewCards.tsx`, `desktop/src/App.tsx`, `desktop/src/workspace/active-project.tsx`, `desktop/src/workspace/WorkbenchShell.tsx`, `desktop/src/pages/OnboardPage.tsx`, `desktop/src/pages/library/DetailPanel.tsx`, `desktop/src/pages/merge/SequenceList.tsx`）**：
  - 修复无视频源预览区叠框与字幕叠字碰撞；修复用户已在切片台查看待挑片项目时右下角提醒卡未及时隐身；修复 Studio 皮肤选中卡暖橙色描边（改回 `var(--accent)`）与下载页「清空/清除」混用；修复首启向导右栏过度撑空并补齐 FFmpeg 缺失卡内快捷「选择目录」按钮；修复 Windows/Linux 顶栏命令面板显示 `⌘ K`（改为 `Ctrl K` + 窄窗 Search 图标）、素材库右栏统一 2×3 按钮网格、合并页副行去重文件名，以及字幕台操作列防截断省略号。

## [1.7.1] - 2026-12-24

「v1.7.x 缺陷修复与体验闭环（v4）」版本：补齐软件内 B 站扫码/Cookie 登录、画质降级防线与复用校验、B 站逐句原始字幕复用、BBDown 软件内一键下载安装，并解决视觉精析默认模型回落、流水线子任务通知刷屏、`waiting_review` 待挑片强提醒与配置模式下拉框排版缺陷。

### Added

- **B 站扫码与 Cookie 登录闭环（`video_workbench/core/qrcode_local.py`, `video_workbench/app/service.py`, `desktop/src/components/BiliAccountCard.tsx`, `desktop/src/pages/settings/SettingsPage.tsx`, `desktop/src/pages/OnboardPage.tsx`, `desktop/shared/ipc-contract.ts`）**：
  - 新增纯 Python 零依赖本地二维码编码器（严格满足 `connect-src 'none'` CSP）与 5 条 B 站账号 RPC（`bili.auth.status / qr.generate / qr.poll / cookies / logout`），凭据加密落盘 `~/.video-workbench/wb.db` + `key.bin`。
  - 实现统一的 `BiliAccountCard` 组件（扫码主路径 + 折叠手动 Cookie 兜底 + 昵称/退出管理），挂载于「设置 → 下载与网络」顶部并作为首启向导可选步骤（可跳过）。
- **B 站画质降级防线、复用校验与高画质覆盖联动（`video_workbench/core/quality_guard.py`, `video_workbench/workers/download_worker.py`, `video_workbench/app/service.py`, `video_workbench/config.py`, `video_workbench/app/errors.py`, `desktop/src/pages/settings/SettingsPage.tsx`）**：
  - 新增下载前 `playurl` 探测与下载后三态裁决：可避免降级（如未登录 480P / 非大会员高档位）默认阻断并引导登录（新增 `QUALITY_DOWNGRADED` 错误码），片源原生封顶（如老视频最高 480P）自动标 `source_capped: true` 放行防止重跑死循环；兼容横屏、电影宽银幕、竖屏与 `1080P+` 高码率识别，设置页提供「可避免降级时阻断 / 仅告警继续」开关。
  - 修复 `_existing_is_same()` 画质校验盲区；高画质重下覆盖自动清理旧编辑代理与不同扩展名残留旧源片、刷新 `source` 资产宽高/时长，同时完整保留已有字幕、笔记、切片候选与下游项目阶段。
- **B 站下载复用逐句原始平台字幕（`video_workbench/core/bili_subs.py`, `video_workbench/workers/download_worker.py`, `video_workbench/core/task_modes.py`, `video_workbench/app/service.py`）**：
  - 新增 `fetch_raw_segments` 走 `_parse_subtitle()` 原始逐句时间戳（零 15 秒/90 字聚合），保留 `bili_human` / `bili_ai` 来源与语言信息；默认「优先人工，无人工用 AI」（设置页支持切换仅人工 / 关闭），失败静默回落本机 ASR，成功复用后流水线自动跳过本机转录。
- **BBDown 软件内一键下载安装与托管发现（`video_workbench/core/bbdown_installer.py`, `video_workbench/core/downloader.py`, `video_workbench/workers/download_worker.py`, `video_workbench/app/service.py`, `desktop/src/pages/settings/DownloadAdvancedSection.tsx`, `desktop/shared/ipc-contract.ts`）**：
  - 新增 `download.bbdown.install` RPC 与 `bbdown.install` 后台任务（RPC 基线 172 → 178）：支持 GitHub API 与 `expanded_assets` 页面双路径容错、复用代理设置、防 zip-slip 安全解压与原子替换回滚，安装至 `~/.video-workbench/tools/bbdown/` 并纳入 `find_bbdown()` 默认查找链（优先级仅次于用户手动指定路径）。
  - 重构设置页「下载后端检测」卡片为结构化逐后端行与卡内语义反馈条，补齐安装中进度条/状态药丸/失败重试，并清理前后端过时的「手动放进 `tools/` 目录」提示文案。
- **待人工挑片强提醒与独立 `action` 提示音（`desktop/src/system/sound.ts`, `desktop/src/workspace/WaitingReviewCards.tsx`, `desktop/src/workspace/waiting-review-alert.ts`, `desktop/src/pages/settings/SettingsPage.tsx`）**：
  - 流水线进入 `waiting_review` 时右下角弹出常驻卡片（带「去切片台挑选」主操作，进入处理或恢复/取消后自动消退），后台失焦时同步发系统通知并闪烁任务栏；3 套音色均新增区分于成功/失败的第 3 种 `action` 提示音与设置页试听按钮。

### Fixed

- **修复配置模式右栏下拉框长选项折行居中挤压（`desktop/src/components/ui/Select.tsx`, `desktop/src/styles/controls.css`, `desktop/src/styles/business-pages.css`, `desktop/src/pages/capture/param-field.tsx`）**：
  - 触发器内文字强制单行左对齐 + 省略号截断，检查器下拉宽放宽至 `208px`，并补齐 `title` 悬浮完整文案。
- **修复视觉精析留空无法跟随默认多模态模型（`video_workbench/app/service.py`, `video_workbench/core/task_modes.py`, `desktop/src/pages/settings/LlmAdvancedSection.tsx`, `desktop/src/pages/capture/StepInspector.tsx`）**：
  - 显式执行 `clip.refine` / 手动精析且 `llm.tasks.vision` 留空时直接回落默认模型；若默认模型为纯文本拒收图像，精准归因报错指路；隐式 `clip_analyze` 保持仅显式配置时触发，统一三处文案口径。
- **修复流水线子步骤乱弹「任务完成」通知（`video_workbench/app/jobs.py`, `video_workbench/infra/repo.py`, `video_workbench/core/task_modes.py`, `desktop/electron/job-activity.ts`, `desktop/electron/shell-ipc.ts`）**：
  - 作业事件附带 `pipeline_id` 与 `type`，主进程静默过滤流水线子任务通知与提示音，统一归口至父流水线终态与 `waiting_review`。

## [1.7.0] - 2026-12-23

「全站柔和微弹动效体系 & 切片人工挑片闭环」里程碑版本：落地 3 档零依赖弹簧动效系统与 FLIP 物理拖拽重排，重构 `clip.review` 显式挑片作用域契约、跨重启待挑片自动恢复与切片台挑片工作条，并修复批量多集确认收尾并发覆写缺陷。

### Added

- **3 档 `linear()` 弹簧动效系统与全站微弹物理交互（`desktop/src/styles/tokens.css`, `desktop/src/styles/motion.css`, `desktop/src/system/desktop-prefs.ts`, `desktop/src/pages/settings/SettingsPage.tsx`, `desktop/src/components/ui/use-flip-reorder.ts`, `desktop/src/workspace/WorkbenchShell.tsx`, `desktop/src/panels/GlobalPanelHost.tsx`, `desktop/src/panels/jobs/PipelineCard.tsx`, `desktop/src/pages/capture/StepInspector.tsx`, `desktop/src/pages/clip/ClipFold.tsx`）**：
  - 设置页「外观」新增「动效手感」3 档下拉：`crisp`（超克制 210ms）/ `balanced`（推荐微弹 260ms，默认）/ `bouncy`（稍柔 Q 弹 330ms），与「减弱动效」并列持久化，统一收口到 `desktop-prefs.ts` 开机首帧同步 `data-motion-preset`、`data-motion` 与 `data-reduce-motion`。
  - 新增零外部依赖 `useFlipReorder` Hook（原生 Pointer Events + FLIP 弹簧让位 + 非法依赖拒绝让位回弹轻颤 + 键盘 `↑`/`↓` 补位），接入 `ModeConfigDialog` 步骤轨、`MergePage` 合并序列与 `PendingMergeSection` 待合并清单。
  - 升级右侧全局工具抽屉 `GlobalPanelHost` 平滑滑入收起、`PipelineCard` / `StepInspector` / `ClipFold` 平滑高度开合、顶栏阶段导航弹簧滑块跟随、浮层微弹曲线与按钮轻按压反馈，同时严守视频播放/波形拖动/字幕编辑零动画禁区。
- **显式 `picked` / `picked_with_highlights` 切片作用域契约与跨重启自动恢复（`video_workbench/core/task_modes.py`, `video_workbench/infra/repo.py`, `video_workbench/app/service.py`, `desktop/shared/ipc-contract.ts`, `desktop/src/pages/capture-logic.ts`, `desktop/src/pages/capture/ModeConfigDialog.tsx`, `desktop/src/pages/capture/StepInspector.tsx`）**：
  - 下游切片模块新增显式 `scope` 选项 `picked`（跟随人工挑片，仅已选）与 `picked_with_highlights`（跟随人工挑片，含派生高光）；不再静默覆盖用户显式指定的 `all` / `chapters` / `highlights` 等全片范围。
  - 类型不匹配非阻断跳过：例如仅勾高光而下游含 `clip.compact`（仅支持 `segment`）时标 `skipped` 并写明原因，不阻断后续精析/文案/导出。
  - 待人工挑片上下文持久化落入现有 `wb_job.result_json`（零 DB schema 迁移、零新增 RPC），启动恢复豁免 `waiting_review` 父任务并自动重建内存待挑片队列与 `PipelineRunTracker`。
  - 配置器新增 `syncPickedScopes` 自动联动（插入 `clip.review` 自动设为 `picked`，移出/删除自动回退并提示），右栏检查器展示 `clip.review` 即将接管的下游步骤链。
- **顶栏待挑片角标与升级版切片台挑片工作条（`desktop/src/workspace/WorkbenchShell.tsx`, `desktop/src/pages/clip/PendingReviewBanner.tsx`, `desktop/src/pages/ClipPage.tsx`）**：
  - 顶栏「切片台」导航按钮实时展示待挑片数量角标，点击直达首个待挑片项目。
  - 升级 `PendingReviewBanner` 为完整挑片工作条：实时统计「已勾 X 章 + Y 高光」、展示后续步骤链与预计跳过提示、提供「仅看已勾」筛选开关、支持多集连续挑片确认后一键切往下一条待挑片项目。

### Fixed

- **修复 `PipelineRunTracker.push()` 与 `finish()` 并发写库 TOCTOU 覆写及 `confirm_review` 提前结束竞态（`video_workbench/core/task_modes.py`）**：
  - 新增 `PipelineRunTracker._write_lock` 串行化 `self.finished` 判定、快照构建与 `repo.job_update()` 落盘（`events.emit` 留在锁外避免死锁），防止进行中快照晚提交把已完成的 `succeeded` 终态覆写回 `running`。
  - 在 `confirm_review` 的 `post_steps` 分支 `leave_waiting_review()` 后补调 `self._maybe_finish(run)`，消除快线程早于 `leave_waiting_review` 退出导致父任务永久挂死在 `running` 的边界竞态。
- **修复既有减弱动效 CSS 标记脱节与外观皮肤预览色块（`desktop/src/system/desktop-prefs.ts`, `desktop/src/pages/settings/SettingsPage.tsx`, `desktop/src/styles/business-pages.css`）**：
  - 修复旧设置页只写 `data-motion="reduced"` 而 `motion.css` 监听 `data-reduce-motion="true"` 的脱节问题，并修正皮肤预览色块显示与视觉细节。
- **清理文档中的内部工具名以满足隐私扫描闸门（`docs/backlog-ui-polish-debt.md`）**：
  - 替换来源说明中的内部工具/模型标识，全仓 `test_privacy_scanner.py` 恢复 0 违规。

## [1.6.0] - 2026-12-23

「体验优化与自动化补全 v3」里程碑版本：修复链接下载接续处理模式断链、补齐采集页链接自动解析、重构处理模式配置器为左右分栏并打通切片台与处理模式共享导出规格预设，新增零外部运行时依赖的轻量自研 Electron 更新器。

### Added

- **轻量自研 Electron 检查更新与自动更新（`desktop/electron/updater.ts`, `desktop/electron/shell-ipc.ts`, `desktop/electron/preload.ts`, `desktop/electron/main.ts`, `desktop/electron/i18n.ts`, `desktop/src/system/updater.ts`, `desktop/src/pages/settings/UpdateCard.tsx`, `desktop/src/workspace/WorkbenchShell.tsx`, `desktop/src/pages/settings/SettingsPage.tsx`, `video_workbench/config.py`, `video_workbench/app/service.py`）**：
  - 零新增 `dependencies` 运行时依赖，直连 GitHub Releases API（自动复用应用设置中的 `download.proxy` 代理），支持 24 小时节流启动静默检查与实时进度/取消。
  - 强制拉取并核验 `SHA256SUMS.txt`（缺失或不匹配立即删除坏文件拒装）；NSIS 安装版经独立退出等待脚本在主进程与 sidecar 全退后拉起标准安装向导，便携版自动定位已校验 ZIP；开发态允许检查但拦截原地自覆盖安装。
  - 顶栏 `(i)` 图标新增克制语义微提示点，关于页新增「软件更新」完整卡片（结构化更新日志、活跃长任务二次确认、失败态一键打开发布页兜底），设置页通知区与关于页共享「启动时自动检查更新」持久化开关（落 `desktop.auto_check_updates`，零 DB 迁移）。
- **共享导出规格预设与切片全量参数对齐（`video_workbench/core/clip_presets.py`, `video_workbench/core/task_modes.py`, `video_workbench/app/service.py`, `video_workbench/config.py`, `desktop/src/pages/clip/ClipExportPresetBar.tsx`, `desktop/src/pages/capture/ClipExportStepForm.tsx`）**：
  - 新增 `clip.export_preset.list / save / delete` 3 条 RPC（基线 169 → 172），含 2 套只读内置预设与用户自定义预设（18 项跨视频导出规格落盘 `workbench.json`，支持动态引用、单步局部覆写、删除引用预设自动回填快照防损坏）。
  - 处理模式 `clip.*` 补齐切片台后端已支持的全部参数（HUD 4 项、BGM 4 项、竖屏 `blur` 与 `crop_x`、`clip.focus.enhance`、`clip.highlights.count/refine`、`clip.analyze.count/refine`、`clip.compact` 底层微调、`clip.copy.regenerate`、`clip.export.skip_exported/output_name`），`ModeConfigDialog` 接入真实 `clip.hud.preview` PNG 实时预览。
- **采集页链接粘贴/输入自动解析（`desktop/src/pages/capture-logic.ts`, `desktop/src/pages/CapturePage.tsx`, `desktop/src/panels/CaptureSourcesPanel.tsx`, `video_workbench/core/youtube.py`）**：
  - 粘贴即触发解析、键盘输入命中有效链接特征后 500ms 防抖自动解析，带 `reqId` 竞态防乱序与改输入即清空旧解析结果，修复无协议头 `youtube.com` / `youtu.be` 链接识别，保留「解析链接」按钮用于手动刷新。
- **已下载项目与素材库「运行处理模式」续跑入口（`desktop/src/pages/capture/RecentDownloadsSection.tsx`, `desktop/src/pages/LibraryPage.tsx`, `desktop/src/panels/library-menu.ts`, `desktop/src/panels/DetailPanel.tsx`）**：
  - 最近下载卡片实时关联展示对应 `pipeline.run` 流水线进度/状态，并对已完成下载项提供一键「运行处理模式」入口；素材库右键菜单与项目详情面板同步补齐入口。

### Changed

- **`ModeConfigDialog` 方案 A 左右分栏重构（`desktop/src/pages/capture/ModeConfigDialog.tsx`, `desktop/src/pages/capture/AddStepPopover.tsx`, `desktop/src/pages/capture/StepInspector.tsx`, `desktop/src/pages/capture/param-field.tsx`, `desktop/src/styles/business-pages.css`）**：
  - 左侧固定流程轨（拖拽/键盘排序 + 实时摘要 + `+ 添加步骤` 分类弹出菜单取代常驻按钮墙），右侧独立滚动检查器配合条件显隐与 9:16 主体跟随前置护栏。
- **清理 `1x1` 假画幅选项与单次输出目录自动重置（`desktop/src/pages/ClipPage.tsx`, `video_workbench/core/task_modes.py`, `desktop/src/pages/CapturePage.tsx`）**：
  - 切片台与处理模式统一收敛至后端真实支持的 `16x9` / `9x16`（老配置含 `1x1` 自动安全归一为 `16x9`）；采集页自定义输出目录仅对本次提交生效，提交成功后自动清空恢复默认。

### Fixed

- **修复链接下载接续处理模式断链与失败重试续跑（`video_workbench/workers/batch_worker.py`, `video_workbench/core/task_modes.py`, `video_workbench/app/service.py`）**：
  - 修复 `batch_worker.py` 轮询子任务仅读顶层 `project_id` 导致链接下载发起的处理模式被静默跳过的 P0 缺陷，改由 `result.project_id` 回退提取并过滤失败子项；对重复视频下载（`reused=True`）自动按 `skip_existing=True` 保护既有字幕与切片成果；`download.retry_failed` 补齐接续原处理模式。

## [1.5.2] - 2026-12-22

补齐「新建处理模式」显式入口与独立草稿新建态，覆盖采集设置与素材库「运行处理模式」两端。

### Added

- **「新建处理模式」显式入口与独立草稿新建态（`desktop/src/pages/capture/CaptureModeBar.tsx`, `desktop/src/pages/capture/ModeConfigDialog.tsx`, `desktop/src/pages/CapturePage.tsx`, `desktop/src/pages/library/RunModeDialog.tsx`, `desktop/src/i18n/zh-CN.ts`, `desktop/src/i18n/en-US-pages.ts`, `desktop/src/styles/business-pages.css`）**：
  - 在采集设置「处理模式」行及素材库「运行处理模式」弹窗并列新增 `+ 新建模式` 次级按钮。
  - `ModeConfigDialog` 新增 `intent="create"` 独立草稿态：从空白步骤起步、取消不污染当前已选模式、自动补前置/级联删除提示弹窗内就地显示、底部按钮互斥收敛为「取消 / + 创建模式」，创建成功后自动关闭弹窗并立即切换至新模式落盘。

### Fixed

- **采集页模式保存回选与摘要垂直居中（`desktop/src/pages/CapturePage.tsx`, `desktop/src/styles/business-pages.css`）**：
  - `saveMode` 改用 `payload.mode?.id || id` 明确回选保存后的模式，避免仅依赖后端 `active_id` 兜底。
  - 固定模式栏按钮 `flex: 0 0 auto` 防止窄窗挤压，移除 `.wb-capture-mode__summary` 遗留 `padding-bottom: 6px` 恢复垂直居中对齐。

## [1.5.1] - 2026-12-22

聚焦「配置处理模式」交互打磨与任务提示文案清理，包含 2 项改动。

### Added

- **「配置处理模式」Pointer Events 拖拽排序与依赖护栏（`desktop/src/pages/capture/ModeConfigDialog.tsx`, `desktop/src/pages/capture-logic.ts`, `desktop/src/styles/business-pages.css`, `desktop/src/i18n/zh-CN.ts`, `desktop/src/i18n/en-US-pages.ts`）**：
  - 支持 Pointer Events 拖拽调整工作流步骤顺序，拖拽过程中实时校验整列前置依赖与 `merge.run`（合并片段）置顶规则，遇非法落点在弹窗固定警示条即时提示拦截原因。
  - 保留紧凑纯图标上/下移按钮，新增拖拽手柄并支持聚焦后键盘 `↑` / `↓` 微调顺序，同步补充单元测试。

### Fixed

- **清理全站用户提示中的裸露 `job_xxx` 编号并修复总结台初始空阶段条（`desktop/src/i18n/zh-CN.ts`, `desktop/src/i18n/en-US-pages.ts`, `desktop/src/i18n/en-US-shell.ts`, `desktop/src/pages/merge/MergeHistory.tsx`, `desktop/src/pages/SummaryPage.tsx`, `desktop/src/pages/summary/jobbar.tsx`）**：
  - 清理总结台及全站 21 处用户可见提示中的原始 `job_xxx` 编号；合并进度条不再直出编号（保留于 `title` 悬停提示供排查）。
  - 总结台任务阶段条在切换任务时重置并从轮询同步 `stage` / `stage_code`，阶段为空时回落显示「排队中…」。

## [1.5.0] - 2026-12-22

「处理模式 v2」里程碑版本：全面升级为 22 模块 4 分组工作流编排、8 套内置预设、切片人工挑片确认节点与素材库全站复用。

### Added

- **22 模块 4 分组工作流编排与 8 套内置预设（`video_workbench/core/task_modes.py`, `desktop/src/pages/capture/ModeConfigDialog.tsx`, `desktop/src/pages/capture-logic.ts`）**：
  - 扩充至 4 分组（`intake` / `subtitle` / `summary` / `clip`）共 22 个可组合模块，拆分独立 `clip.compact`、`clip.highlights`、`clip.refine`、`clip.copy`、`clip.cover`、`clip.chapters.text`、`clip.deliver`、`media.proxy`、`summary.export` 等能力，行内保留核心形态参数、其余折叠至高级参数抽屉，默认跟随全局设置。
  - 100% 兼容既有 5 套内置模式 ID（`download_only`、`transcribe_summary`、`refine_sub_summary`、`summary_clips`、`merge_full`），新增 3 套高频预设：`longform_to_nle`（长录播分章进剪映）、`bilingual_hardsub`（外语双语硬字幕出片）、`knowledge_obsidian`（知识视频出笔记包）。
  - 补齐 `clip.export` 选 `9:16 + 主体跟随` 时缺少 `clip.focus` 的自动联动提示与一键补齐护栏；`clip.chapters.text` 落盘写出 `.chapters.txt` 到输出目录。
- **切片人工挑片确认节点 `clip.review`（`video_workbench/core/task_modes.py`, `desktop/src/pages/clip/PendingReviewBanner.tsx`, `desktop/src/pages/ClipPage.tsx`, `desktop/src/panels/jobs/PipelineCard.tsx`）**：
  - 支持在流水线中显式插入 `clip.review` 手动确认门禁，多项目各自独立挂起、逐集放行（零 DB schema 迁移）；切片台新增待确认横幅，确认后将勾选的 `selected_candidate_ids` 向下游透传并续跑（含 `clip.highlights` 产出自动并入下游作用域）。
  - 批量切片下游步骤启用单条隔离容错，部分成功落 `partial_ok` 不阻断整批流程，仅 0 条成功时阻断。
- **素材库全站复用与智能跳过（`video_workbench/core/task_modes.py`, `desktop/src/pages/library/RunModeDialog.tsx`, `desktop/src/pages/LibraryPage.tsx`）**：
  - 支持从素材库对已有单/多个项目一键套用处理模式，默认智能跳过已有前置产物（代理、字幕、总结、候选）以保护人工成果，并提供「强制重跑已有步骤」（`force_rerun`）勾选项；含 `merge.run` 时自动预填 ≥2 项待合并清单、单项目明确拦截。
- **4 条新增 RPC 与实时事件契约（`video_workbench/app/service.py`, `desktop/shared/ipc-contract.ts`, `tests/wb/rpc_baseline.txt`）**：
  - 新增 `task_mode.run_projects`、`task_mode.pending_reviews`、`task_mode.confirm_review`、`task_mode.cancel_review`（RPC 基线 165 → 169），扩展 `task_mode.list` 返回分组/样式/模型/引擎列表，新增 `task_mode.waiting_review` 与 `task_mode.pending_reviews` 事件。
- **真实 4 闭环 E2E 脚本（`desktop/e2e/task-modes-v2/run.py`）**：
  - 覆盖 4 条端到端业务闭环及三皮肤（`studio` / `ark` / `exhibition`）双语界面核验。

### Changed

- **解除 `clip.analyze` 对 `summary.run` 的硬依赖（D5，`video_workbench/core/task_modes.py`）**：`clip.analyze` 仅硬依赖 `transcribe`，`summary.run` 降为软参考（有则注入，无则独立分章），老自定义模式仍完全兼容。
- **三皮肤语义色与双盲审 UI 收口（`desktop/src/styles/business-pages.css`, `desktop/src/styles/tokens.css`, `desktop/src/i18n/zh-CN.ts`, `desktop/src/i18n/en-US-pages.ts`）**：统一使用语义 token、收紧文案与交互细节，旧 `video_workbench/web/js/pages/newtask.js` 对新参数 `kind` 优雅降级。

## [1.4.4] - 2026-12-21

聚焦日常桌面体验与 B 站章节规范对齐，完成 6 项修复与体验改进。

### Fixed

- **任务/导出队列「打开输出目录」误调播放器问题（`desktop/electron/platform/fs-actions.ts`, `desktop/src/panels/JobsPanel.tsx`, `desktop/src/panels/queue-menu.ts`）**：修复点击「打开输出目录」时误用系统播放器直接打开视频的问题，现改为文件在资源管理器中定位高亮、目录直接进入。
- **全站文字框选（`::selection`）对比度（`desktop/src/styles/base.css`, `desktop/src/styles/tokens.css`）**：提升全站文字选中高亮对比度，确保全皮肤与自定义强调色均满足 WCAG AA/AAA。
- **B 站章节文本 16 字上限严格对齐（`video_workbench/core/chapters_export.py`, `video_workbench/app/service.py`, `video_workbench/resources/prompts/clip_candidates.md`, `video_workbench/resources/prompts/clip_chapters.md`, `desktop/src/pages/clip/ClipChapterTextCard.tsx`, `desktop/src/pages/clip/clip-logic.ts`）**：收紧 AI 章节生成提示词，导出自动裁剪并默认不拼接副标题，剪辑标题新增实时字数计数与 `< 5s` 章节间隔提醒。

### Changed

- **切片台「候选切片」一键折叠/展开（`desktop/src/pages/clip/ChapterTreeList.tsx`, `desktop/src/pages/ClipPage.tsx`）**：标题栏新增「全部折叠 / 全部展开」按钮。
- **总结台「继续打磨」输入栏布局优化（`desktop/src/pages/SummaryPage.tsx`）**：将「继续打磨」输入栏上移至草稿/发布切换栏下方、总结正文正上方。
- **设置页「通知」与提示音风格重构（`desktop/src/pages/settings/SettingsPage.tsx`, `desktop/src/system/desktop-prefs.ts`, `desktop/src/system/sound.ts`）**：拆分通知触发时机与「提示音风格」（清脆双音 / 柔和木琴 / 极简轻响），接入真实成功/失败合成音且静音时严格禁播。

## [1.4.3] - 2026-12-21

Fixes Windows `WinError 206` failures on long-form exports with dozens of chapter HUD cards, normalizes clip export filenames with a 240-character Windows path budget, and adds optional custom filename and output folder selection to the Clip workbench.

### Added

- **Custom Output Filename & Folder Picker in Clip Workbench (`video_workbench/core/exporter.py`, `video_workbench/app/service.py`, `desktop/src/pages/ClipPage.tsx`)**:
  - Added optional `output_name` to `clip.export` and `clip.export.merged` (auto-strips duplicate `.mp4`, sanitizes illegal Windows characters, rejects all-illegal names with `VALIDATION`, and preserves `(2)` deduplication).
  - Added optional `out_dir` across `clip.export`, `clip.export.batch`, and `clip.export.merged`, reusing the existing `_resolve_manual_out_dir` + `fs.pick(kind="dir")` allowlist, checking free disk space against the real target drive, including `out_dir` in `skip_exported` signatures, and routing export-history reveal through `subtitle.reveal_export` so custom external folders open cleanly.
  - Added aligned **Folder** (`clip-out-dir`) and **File name** (`clip-output-name`) fields in the Clip Export inspector with one-click reset; switching clips clears custom filename while keeping the chosen output folder.

### Fixed

- **Windows `WinError 206` on Large Multi-Range / Chapter-HUD Exports (`video_workbench/core/hud_overlay.py`, `video_workbench/infra/ffmpeg.py`, `video_workbench/app/service.py`)**:
  - Switched large HUD overlays (>16 cards) from repeating `-loop 1 -i <path>` CLI flags to `movie=` filtergraph sources (`MOVIE_SOURCE_THRESHOLD = 16`) with short cache filenames (`001_card.png` / `001_pill.png`).
  - Auto-externalized long `-filter_complex` graphs into temporary UTF-8 files via runtime-probed `-/filter_complex` (FFmpeg 7–9) or `-filter_complex_script` (FFmpeg 4–6) with guaranteed cleanup, slashing an 88-HUD multi-range export command from 33,278 chars down to ~760 chars.
  - Added 0-second pre-flight command-length guard before Step A segment encoding and translated `OSError(winerror=206)` into structured `PROCESS_FAILED` errors instead of opaque `INTERNAL`.
- **Clip Filename Duplication & Windows `MAX_PATH` Budget (`video_workbench/core/exporter.py`)**:
  - Deduplicated `clip_filename` when project title and candidate title match (eliminating `Title_Title_...` repeats on whole-video / merged exports) and capped full output paths at `WIN_SAFE_PATH_LIMIT = 240` while preserving timecodes, mode suffixes, and `.mp4`.

## [1.4.2] - 2026-12-19

Adds 8 built-in clip subtitle presets (4 paired 16:9 / 9:16 styles), guards cross-aspect clip hardsub exports against `1.78×` scaling blowups, introduces explicit forced re-transcription with stale cache invalidation, and improves subtitle review panel ergonomics.

### Added

- **8 Built-in Clip Subtitle Presets (`video_workbench/core/styles.py`)**:
  - Added 4 paired landscape/portrait presets built purely on Windows system fonts (`Microsoft YaHei` true bold/regular) with zero external font dependencies: `清爽口播（横屏/竖屏）`, `暖黄高亮（横屏/竖屏）`, `实底黑框（横屏/竖屏）` (`ass` + `BorderStyle=3`), and `纪录克制（横屏/竖屏）`.
  - Preserved existing `default` and `rounded-default` presets unchanged; `db.py` migration automatically seeds all 10 built-in rows on upgrade.
- **Forced Re-Transcription & Stale ASR Cache Invalidation (`video_workbench/app/service.py`, `video_workbench/core/transcriber.py`, `desktop/src/pages/subtitle/TranscribeDialog.tsx`)**:
  - Added optional `force` parameter on `transcribe.start` (defaulted on when re-transcribing an existing subtitle track in Subtitles) and invalidated `transcript.wb.json` whenever `transcript.json` is overwritten by edits, splits, optimizations, or imports.
  - Included `split_max_cjk` / `split_max_en` in `transcriber.cache_key` so older caches and changed rule-split limits refresh cleanly.
- **Subtitle Review Panel Apply-All (`desktop/src/pages/SubtitlePage.tsx`)**:
  - Kept the review panel apply footer pinned and visible and added apply-all for pending split suggestions.

### Fixed

- **9:16 ↔ 16:9 Cross-Aspect Clip Hardsub Scaling Guard (`video_workbench/core/styles.py`, `video_workbench/app/service.py`)**:
  - Added `adapt_style_for_canvas(style, width, height)` in `_clip_style_ass` so exporting a `landscape` preset onto `9:16` (`1080×1920`) aligns the copied reference orientation instead of blowing up `72px` to `128px`, and lifts bottom-aligned margins to at least `PORTRAIT_SAFE_MARGIN_V = 320` to stay clear of short-video platform UI.

## [1.4.1] - 2026-12-19

Bugfix & quality release resolving clip hardsub readability, style preview fidelity, multi-range subtitle seam accuracy, and Windows font family resolution.

### Added

- **Automatic Zero-LLM Rule Split on Transcription (`video_workbench/core/subtitle_split.py`, `video_workbench/core/transcriber.py`)**:
  - Exposed `rule_split_segments` reusing `_rule_ranges` so long aligned VAD chunks (e.g., `qwen3-asr` 20–30s segments) are automatically split into concise 1-line subtitle cues before atomic `os.replace` persistence, while skipping unaligned/wordless segments untouched.
- **Clip Export Long-Subtitle Warning & Trailing Punctuation Toggle (`video_workbench/app/service.py`, `desktop/src/pages/ClipPage.tsx`)**:
  - Added read-only `subtitle_health` summary to `clip.candidates` and a non-blocking warning bar with one-click jump to Subtitles when hardsub export detects legacy unsplit long cues.
  - Wired optional `strip_punctuation` (default off) across `clip.export`, `clip.export.batch`, and `clip.export.merged` for both hardsub ASS and softsub SRT outputs.

### Fixed

- **Multi-Range Clip Subtitle Seam Trimming & Deduplication (`video_workbench/core/clip_ranges.py`)**:
  - Upgraded `remap_segments_for_ranges` to preserve verbatim text for unclipped cues, trim by word timestamps only across range boundaries, route wordless / `unaligned_words` cues to their single longest-overlapping range without duplication, and clamp crossfade boundary overlaps across trailing cues.
- **ASS Monolingual MarginV, BorderStyle 1/3 Split & Inline Tag Preservation (`video_workbench/core/subtitles.py`)**:
  - Monolingual exports no longer inflate `MarginV` by bilingual secondary-line height; `BorderStyle=3` now maps `background_color`/`background_opacity` cleanly to `OutlineColour` without polluting `BorderStyle=1` outline opacity via `\3a`; monolingual dialogues now preserve `_tag_block` (`\alpha` / `\blur`).
- **StylePreviewCanvas Fidelity (`desktop/src/pages/settings/styles/StylePreviewCanvas.tsx`)**:
  - Aligned ASS fast preview with real FFmpeg rendering for `outline_opacity`, `border_style=3` background boxes, `shadow_*`, `opacity`, and `blur` using `globalAlpha` and `#RRGGBBAA` (zero hardcoded `rgba(` literals) while avoiding double shadow on outlined text.
- **Windows OpenType Font Family Resolution (`video_workbench/infra/fonts.py`, `video_workbench/app/service.py`)**:
  - Parsed OpenType `name` tables (`nameID=1`, zh-CN preferred over en-US) across both `HKLM` and `HKCU` font registries with process-level caching and automatic Full Name → Family Name fallback so custom Windows fonts (e.g., `舟方日明 不斜` → `舟方日明体`) match reliably in `libass`.
- **Single-Range Softsub Timestamp Alignment (`video_workbench/app/service.py`)**:
  - Kept source video timestamps on generated single-range softsub SRTs so `exporter.build_args` `-itsoffset` does not double-shift cues into negative timestamps.

## [1.4.0] - 2026-12-19

Feature & UX polish release introducing **Chapter HUD Overlay & Live Preview**, **EBU R128 Audio Loudness Normalization (`loudnorm`)**, **Bilibili Chapter Jump Text & MP4 Chapter Metadata**, **Merged Multi-Chapter Export**, **Global CJK/Mixed ASS Subtitle Auto-Wrapping**, and a comprehensive **ClipPage & StatusBar UI/UX Debt Cleanup**.

### Added

- **Chapter HUD Overlay & Live Preview (`clip.hud.preview`)**:
  - Pillow transparent PNG + FFmpeg `overlay` rendering pipeline supporting both `chapter_card` (chapter-opening title + subtitle card) and `card_and_badge` (opening card + persistent mini corner badge), three visual themes (`dark`, `light`, `minimal`), configurable position (`top_left` / `top_right`) and display duration, and safe-zone layout for both `16:9` landscape and `9:16` portrait exports.
  - Real-time WYSIWYG HUD card + mini badge preview inside the Clip Export tab.
- **Merged Chapter Export, Audio Loudness Normalization & Bilibili Chapter Jump Copy (`clip.export.merged`, `clip.chapters.text`)**:
  - Multi-chapter merged export (`整片带章导出` / `合并勾选章节导出`) with accurate multi-segment timeline remapping (accounting for audio crossfade seams), optional EBU R128 `-16 LUFS` loudness normalization (`loudnorm`), and optional MP4 `FFMETADATA1` chapter embedding; enabling HUD, loudnorm, or MP4 chapters automatically locks export mode to `precise`.
  - Editable candidate `subtitle` (`简介 / 副标题`) wired through `clip.analyze`, `clip.create`, `clip.update`, and chapter outputs.
  - One-click Bilibili chapter jump text generation (`MM:SS 标题｜简介`) across `project`, `candidate`, and `merged` scopes with copy feedback and `.chapters.txt` companion output.

### Changed

- **ClipPage 3-Tab Inspector & Single-Primary-CTA Ergonomics**:
  - Reorganized right Inspector into `剪辑` / `导出与交付` / `封面与文案`, promoted `导出当前` + live spec summary (`16:9 · 精确 · 无字幕`) to the top bar, added `?` 3-step quick help and empty-state guidance, and enforced a dynamic single solid primary CTA (`AI 分析` when empty → `导出当前` once candidates exist).
  - Flattened nested Inspector borders, separated focused (`--border-strong`) vs checked (`--accent`) chapter states, aligned frame-nudge controls into 2 clean rows, renamed「去水」to「去水剪辑」(`Trim Filler`), replaced mismatched `Wand2` icons with `<Play>` / `<Check>`, pushed destructive「删除」to the right edge, and moved status feedback from the 38px inline banner to non-disruptive `Toast` notifications without raw `job_xxx` IDs.
  - Simplified `StatusBar` hardware trigger to plain text with a clean disk divider and hid idle progress tracks / `-- -- ETA --` placeholders.
  - Improved `1100×720` narrow-viewport ergonomics: preserved full-width 16:9 video preview with zero internal scrolling, labeled collapsed Inspector toggle as「剪辑与导出」(`Edit & Export`), kept command palette (`⌘K` / `⌘`) visible, and prevented timeline zoom drift (`refitOnWidthChange`) across viewport/skin transitions.
  - Unified all sitewide refresh buttons onto a shared 500ms spin animation honoring `prefers-reduced-motion`.

### Fixed

- **Global ASS Subtitle Auto-Wrapping & Bilingual Line-Height Avoidance (`video_workbench/core/subtitles.py`)**:
  - Added CJK/mixed-language width-aware line wrapping in `format_ass` aligned with frontend `StylePreviewCanvas` width metrics and automatic bilingual secondary-track vertical clearance so 16:9 and 9:16 hardsub exports neither overflow nor overlap.
- **Batch Download Titles, Local Model Probe Diagnostics, Settings Alignment & i18n**:
  - Fixed `download.batch` title extraction, added localized Chinese diagnostics for local LLM probe `URLError` timeout/connection-refused failures, localized `thinking_protocol` labels, added completed checkmark icons in JobsPanel, fixed `.settings__stack .styles__cards` width alignment across all 10 Settings tabs (`820px`), tightened narrow proxy badges with tooltip + ellipsis, and fixed left-edge clipping on the video seekbar thumb at `00:00`.

## [1.3.0] - 2026-12-18

Major architectural upgrade unifying the entire local ASR stack onto **CrispASR (`v0.8.60`, MIT, on-demand Vulkan/CPU runtime)** while retiring all five legacy Python/ONNX/CUDA engines (`faster-whisper`, `ctranslate2`, `sherpa-onnx`, `onnxruntime`, `tokenizers`) and the 1.1 GB CUDA installer.

### Changed

- **统一 ASR 底座：CrispASR 取代三引擎矩阵。** Whisper、Parakeet-TDT 与 Qwen3-ASR 现在共用一个按需下载的
  CrispASR 运行时（`v0.8.60`，MIT），优先走 Vulkan（NVIDIA / AMD / Intel 显卡通用，约 38 MB，彻底告别
  1.1 GB CUDA 下载），枚举不到可用显卡或运行异常时自动熔断降级到 9.5 MB CPU 构建；降级状态持久化在
  `models_root/runtimes/crispasr/runtime.json`，重启后仍然有效。模型权重统一为 GGUF（Qwen3 / Parakeet /
  Aligner）与 GGML（Whisper / Silero VAD），全部按 SHA-256 校验后落盘，支持国内多源回退、断点续传与离线导入。
- **退役 `faster-whisper` / `ctranslate2` / `sherpa-onnx` / `onnxruntime` / `tokenizers`。** 五个包从
  `requirements-wb.txt` 移除，代码里零 import，两个 spec 的 `excludes` 与第二道二进制过滤都点名挡住。
  老用户升级后 `models_root` 下残留的旧引擎与旧 CUDA 目录，会在「设置 → 模型」显示温和的清理横幅，
  经两步确认后安全释放空间（白名单保护新版 `crispasr/` 与 `runtimes/`）。
- **Sidecar 打包瘦身与反偷渡双门禁。** `video_workbench_sidecar.spec` 的 `hiddenimports` 收敛到 CrispASR
  六个模块，`_WANT` 只剩 `cv2` 与 `yt_dlp`；`video_workbench.spec` 同步。纯净隔离环境实测 `resources/sidecar`
  从 S1 基线 415.9 MB（迁移前实盘 354.0 MiB / 1,935 文件）压降至 **240.5 MB（229.4 MiB / 1,289 文件，
  较实盘瘦身 124.6 MiB / -35.2%，较 S1 基线瘦身 175.4 MB / -42.2%）**，NSIS 安装包降至 **292.8 MB**、
  便携 ZIP **366.2 MB**。验收与 CI 升级为 `check_sidecar_crispasr_clean` 反偷渡双门禁，强制确保零退役包残留
  且零按需底座（`crispasr.exe` / `ggml-vulkan.dll` / `ggml-cpu.dll`）随包分发。

### Fixed

- **开启 CrispASR 原生逐片进度（`-pp`），修复长视频卡在 `生成字幕 92.9%` 的假卡死。** 此前 `output` 正则会误匹配
  Qwen3 启动日志 `output_dim=2048` 与每片日志 `via model output`，导致进度条第 3 秒直接飙到 92.9% 且无法算出 ETA；
  现已恒定传 `-pp` 解析三引擎原生逐片百分比（显示 `语音识别与对齐 (i/N)` 与实时 ETA），加单调不回退闸门，并直接
  读取 `audio.wav` 文件头填入真实 `duration_ms`。同时补齐 Qwen3 stderr 语种提取（`crispasr[qwen3]: detected 'zh'`）。
- **设置页改完转录配置，不重启直接生效。** `WorkbenchService` 注册 `transcribe` job handler 时改为零参 callable，
  每次转录现读最新 `cfg.transcribe` 与 `models_root`，避免不重启时弹窗「跟随全局」仍跑启动旧快照。
- **纯音乐 / 静音素材经 Silero VAD 过滤后不再误判崩溃。** 整段无语音时 CrispASR 退出 0 且不写 JSON，现已按空字幕
  正常收口（「未识别到语音」），并修复首启体检未下载模型时仍兜底显示旧版「约 1.6 GB」体积文案的问题。

## [1.2.0] - 2026-12-17

Major upgrade introducing **Pure-ONNX Multi-Engine Local ASR**, **Whisper-tiny Auto Language Routing**, and **Companion Word-Level Forced Alignment** (zero PyTorch / zero GPL).

### Added

- **Multi-Engine ASR Architecture (`faster-whisper` + `Parakeet-TDT 0.6B v3` + `Qwen3-ASR 1.7B/0.6B`)**:
  - Unified ASR engine abstraction, centralized `model_catalog.py` with per-file SHA-256 verification and companion component resolution, engine-aware hotwords, and cache keys incorporating `(engine, model, hotwords)`.
  - **Parakeet-TDT 0.6B v3 (INT8 ONNX via `sherpa-onnx`)**: Ultra-fast pure-CPU English & 25 European languages engine (~0.06x RTF on CPU) with Silero VAD <= 20s chunking, subword-to-word timestamp merging, greedy vs `modified_beam_search` hotwords, and non-ASCII Windows path fallback.
  - **Qwen3-ASR (1.7B Q8 / 0.6B INT8 ONNX) + Companion `Qwen3-ForcedAligner-0.6B`**: Pure-CPU Chinese / Cantonese / mixed-language ASR with strict two-stage memory orchestration (ASR inference → explicit release + GC → ForcedAligner word alignment → explicit release + GC), original punctuation preservation, and per-chunk linear-interpolation fallback flagged as `qa_flags: ["unaligned_words"]`.
  - **Whisper-tiny LID & Silent Auto Router (`engine="auto"`)**: Zero-overhead bypass when only one engine is installed; 3-point Silero VAD speech sampling + `sherpa_onnx.SpokenLanguageIdentification` voting across multi-engine pools (Chinese/mixed → Qwen3-ASR, English/European → Parakeet-TDT, graceful fallback within downloaded pool).
  - **Bilingual Onboarding & Demo Media**: Added `demo_intro_en.mp4` for `en-US` first-run flows alongside `demo_intro.mp4` (`zh-CN`), plus hardware/locale-aware `recommended_asr` suggestions.
- **Multi-Engine Desktop UI & Subtitle QC**:
  - Engine selector (`Auto` / `Qwen3-ASR` / `Parakeet-TDT` / `Whisper`), capability-driven disabling of GPU/compute controls on pure-CPU ONNX engines, two-tier hotword guardrails, grouped model manager with companion aligner status & one-click `lid-whisper-tiny` download banner, per-run overrides in `TranscribeDialog`, and `unaligned_words` inline warning markers + QC filter chip in `SubtitlePage`.
  - Added 91-assertion frontend contract suite (`desktop/src/tests/asr-phase4b.mjs`), 8-tooth mutation guard (`scripts/asr_phase2_teeth.py`), and `check_sidecar_sherpa` / `check_sidecar_tokenizers` packaging locks.

### Changed

- Updated `video_workbench_sidecar.spec`, `scripts/build_desktop_release.py`, `scripts/accept_desktop_package.py`, `.github/workflows/build-windows.yml`, and `THIRD_PARTY_NOTICES.md` to bundle and verify `sherpa-onnx`, `onnxruntime`, and Rust `tokenizers` while maintaining zero GPL binaries across all 3,900+ shipped files.

## [1.1.0] - 2026-12-15

Major upgrade introducing **Longform Auto-Clip v2** and the **DaVinci-style Hybrid Workbench** with sitewide UI/UX declutter.

### Added

- **Longform Auto-Clip & 3-Level Chapter Tree**:
  - High-concurrency MAP→REDUCE chaptering (`clip.concurrency`, default `6`, adaptive 429 backoff) producing adaptive 3-level trees (`Chapter → Section → Highlight`) with computed parent envelopes and configurable chapter granularity (`15–30 min`, `30–60 min`, `topic-only`).
  - Independent parent/child `ranges`, multi-range compaction/restore (`clip.compact` / `clip.compact.restore`), topic compilation (`clip.topic.compile`), adjacent section merging (`clip.chapter.merge`), safe chapter deletion choices, and audio-crossfade multi-range export + NLE flattening.
  - Real fractional job progress reporting (`ctx.progress`) across all clip phases and clean cooperative cancellation with zero partial tree corruption.
- **DaVinci Hybrid Workbench & 40px Panel Rail**:
  - Subtitle and Clip pages adopt a single-screen anchored layout (upper preview + editor list, fixed `196px` bottom waveform timeline, collapsible right Inspector with auto-collapse at `1100×720`).
  - Right auxiliary panels (Jobs / History / Export Queue) collapse into a `40px` icon rail with live progress/error badges and non-disruptive overlay drawers (`Escape` to close).
  - Settings Speech Model section now collapses into a compact secondary disclosure menu showing the active default model and download status.
- **Design System Boundary Checklist**: Appended §4.1 (10-item interactive boundary checklist) to `DESIGN.md`.

### Changed

- **Sitewide UI/UX Declutter**:
  - Moved layout switching into the top-bar Layout Menu and removed in-page workspace view segmented controls and unused `ParamsPanel`.
  - Converged solid primary CTAs to at most one per screen, unified filter/checkbox visual grammar, narrowed Settings rail to `156px`, fixed sticky subtitle style preview + dark-mode color swatch inner rings, and replaced color-only publish gate dots with semantic status icons.
  - Folded low-frequency actions into popovers/menus, hid zero-count stage chips and empty pagination controls, and replaced raw ISO timestamps with localized readable times.

### Fixed

- Resolved P0 desktop defects across subtitle table zero-overflow editing, clip preview/timeline clipping, stale toast leakage across project switches, misplaced CUDA installer copy in ASR Settings, and `1100px` status bar right-edge clipping.
- Sanitized repository privacy checks (`PRIVACY_VIOLATIONS=0`).

## [1.0.0] - 2026-12-08

First public release of **Sublate** for Windows x64.

### Added

- **Brand & Desktop Shell**: Rebranded from VideoWorkbench to **Sublate** (*Aufhebung*) with a constructivist triad mark, launch slate animation, three built-in skins (`Studio`, `Ark`, `Exhibition`) plus `System` auto-follow, and 8 curated accent presets with custom color picker.
- **Adaptive Windows Icons**: Live theme and accent color sync across the window titlebar, taskbar button, Desktop/Start Menu shortcuts, and AppsFolder via Win32 `SHChangeNotify`.
- **Full Local-First Video Pipeline**:
  - **Ingest**: Bilibili (`BV`/`av`/`ep`/`ss`/collections), YouTube single videos & playlists (with chapter parsing and human-subtitle reuse), and local media files.
  - **Local ASR & Subtitles**: Offline `faster-whisper` (CUDA with automatic CPU fallback), subtitle editor, QA checks, AI-assisted optimization, bilingual translation with glossary, and style presets.
  - **AI Summary & Obsidian Export**: BYOK OpenAI-compatible gateways and zero-key local Ollama / LM Studio; exports `<title>.md` + `assets/` (or ZIP) with 1280px sampled keyframes, 10-key frontmatter, platform timecode backlinks, and Collection MOC.
  - **Clips & 5-Channel NLE Delivery**: Source timeline rough cut (`2s` snapping, `±1` frame stepping) exporting to FCPXML 1.10 (default), OpenTimelineIO, Premiere Pro XMEML v4, generic media bundle, and JianYing 5.9.x / CapCut international drafts (JianYing 6.0+ read-only probe, never decrypted).
  - **Merge & Human-Gated Publish**: Multi-clip merge with spec-aware re-encoding, plus a three-gate human confirmation flow for Bilibili drafts.
- **MCP Server & Agent Skill**: Zero-TCP local `stdio` MCP server exposing 12 non-publishing tools (`python -m video_workbench.mcp_server`, frozen sidecar `--mcp`, and `videoworkbench-mcp.cmd`), bundled with `skills/videoworkbench/SKILL.md` and one-click JSON copy in Settings.
- **Bilingual UI (`en-US` / `zh-CN`)**: Live zero-restart switching across the entire desktop app and OS-locale auto-detection on clean first launch.
- **Zero-Friction Packaging & Supply-Chain Hygiene**: GitHub Actions `windows-latest` NSIS installer + portable ZIP + `SHA256SUMS.txt`, bundled LGPL FFmpeg (zero GPL binaries), strict CSP (`connect-src 'none'`), zero TCP listeners, and automated privacy scanning (`scripts/scan_privacy.py`).

### Fixed

- Added custom edit context menu (cut/copy/paste/select-all) and clipboard read IPC for text inputs inside the frameless desktop shell.
- Added Win32 `SHChangeNotify` and race guards when syncing dynamic shortcut and taskbar icons on theme/accent switch.
- Canonicalized Windows 8.3 short paths in desktop smoke and package probes.

[1.2.0]: https://github.com/cunnak/sublate/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/cunnak/sublate/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/cunnak/sublate/releases/tag/v1.0.0
