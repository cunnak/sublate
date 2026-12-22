# Sublate 体验优化与自动化补全 v3 · 四批施工计划书

> 依据决策档：[decisions-sublate-ux-polish-v3.md](./decisions-sublate-ux-polish-v3.md)（D0–D9 已全部封板）
> 基线状态：仓库 `c:\Users\b1596\Desktop\videoworkbench（dsh）\repo`，分支 `main` @ `fbe1e6f`（`v1.5.2`）
> **工作区基线提醒**：开工前先核 `git status --short`（当前存在 `desktop/e2e/*/evidence/`、`video-workbench.log`、`wb-desktop-accept-*/` 等未跟踪临时目录，严禁 `git add -A`，所有 `git commit` 必须带显式 `-- <pathspec>`）。建议从 `main` 切出特性分支 `feat/sublate-ux-polish-v3` 施工。
> **协作分工（D9 + `~/.agents/team.md`）**：
> - **AGY 主控**：读取决策/计划、给 DSH 下发自包含任务单、每批独立审查 `git diff` + 实跑端到端业务闭环门禁、发现缺陷打回 DSH 重修、获用户确认后执行本地 `git commit`。
> - **DSH 后端施工**：`provider: "magpie"`, `model: "trae-cn/deepseek-v4.1-flash-max"`（备胎 `workbuddy/deepseek-v4.1-flash`），`reasoningEffort: "high"`（复杂改法 `max`）。
> - **DSH 前端与三皮肤盲审**：`provider: "magpie"`, `model: "trae-cn/minimax-m4"`（备胎 `workbuddy/minimax-m4`），UI 盲审必须用**全新空白只读上下文**（`permissionPreset: "read-only"`, `ephemeral: true`）只看渲染截图 + `DESIGN.md` 打分（目标 ≥ 9/10）。
> - **禁止在 DSH 内部再叠一层常规交叉互审**（AGY 主控已构成异构终审）。

---

## 一、范围、Non-Goals 与核心契约

### 1.1 范围
1. **Batch 1（P0 止血 · 下载接续流水线与续跑入口 + 清理 `1x1`）**：修复链接下载后处理模式 100% 静默跳过的 P0 断链、补齐失败重试接续与已下载项目续跑入口、单次输出目录自动重置、删除 `1x1` 假选项。
2. **Batch 2（采集页链接自动解析）**：粘贴即解析 + 500ms 有效特征防抖 + `reqId` 竞态防乱序 + 改输入清旧表 + 无协议头 YouTube 修复 + 「解析中…」状态反馈。
3. **Batch 3（核心重点 · 共享导出规格预设 1c + 切片全量参数对齐 + `ModeConfigDialog` 方案 A 左右分栏重构）**：后端预设 CRUD 与 `task_modes.py` 全量切片参数落地 + 左右分栏检查器与条件显隐 + 切片台与处理模式共享预设。
4. **Batch 4（轻量自研检查更新与自动更新）**：Electron 主进程零新增运行时依赖更新器 + GitHub Releases API（复用代理）+ `SHA256SUMS.txt` 校验 + 等待旧进程与 sidecar 退出拉起 NSIS 安装向导 / 便携包定位 + 顶栏微提示点 + 关于页更新卡 + 设置页自动检查开关。

### 1.2 明确 Non-Goals
- 不新增后端尚未实现的切片编码器/分辨率/码率/自定义 LUFS/自定义分析提示词/YouTube 章节格式。
- 不修改 SQLite schema（零 DB 迁移）。
- 不引入 `electron-updater` 或任何新的 `desktop/package.json` `dependencies` 运行时包。
- 不硬编码第三方 GitHub 加速镜像域名。
- 不执行 `git push` 或发布新 GitHub Release（除非用户另行明确要求）。

### 1.3 新增契约汇总

#### A. 后端 RPC（同步更新 `tests/wb/rpc_baseline.txt` 171 → 174）

| RPC 名称 | 参数 | 返回值 | 说明 |
|---|---|---|---|
| `clip.export_preset.list` | `undefined` | `{ items: ClipExportPreset[], default_id: string }` | 返回 2 套只读内置预设 + 全部自定义预设（存 `workbench.json` `clip.export_presets`） |
| `clip.export_preset.save` | `{ id?: string, name: string, config: ClipExportPresetConfig }` | `{ preset: ClipExportPreset, items: ClipExportPreset[] }` | `id` 为空新建（生成 `cep_<12hex>`），非空覆盖同名自定义预设（禁止覆盖内置 ID，名称去重校验） |
| `clip.export_preset.delete` | `{ id: string }` | `{ deleted: string, migrated_modes: string[], items: ClipExportPreset[] }` | 禁止删除内置预设；删除前扫描 `app.task_modes` 中引用该 `export_preset_id` 的 `clip.export` 步骤，**自动把该预设快照合并回填为普通参数并清空 `export_preset_id`**，防止老模式损坏（D8） |

**共享导出规格预设字段集（18 项，D8-7b）**：
- `aspect` (`"16x9" | "9x16"`)、`vertical_mode` (`"" | "center" | "blur" | "follow"`)、`crop_x` (`0.0..1.0`, 默认 `0.5`)、`mode` (`"precise" | "fast"`)
- `subtitle_mode` (`"none" | "soft" | "hard"`)、`style_id` (`string`, 被删样式运行时自动回落默认并记非阻断提示)、`strip_punctuation` (`bool`)
- `hud_enabled` (`bool`)、`hud_mode` (`"chapter_card" | "card_and_badge"`)、`hud_style` (`"dark" | "light" | "minimal"`)、`hud_position` (`"top_left" | "top_right"`)、`hud_duration_sec` (`3.0..10.0`, 默认 `4.0`)
- `loudnorm` (`bool`)、`write_chapters` (`bool`)
- `bgm` (`string`, 执行时非空且文件缺失则明确抛 `WBError("NOT_FOUND", ...)` 拦截)、`bgm_volume` (`0.0..1.0`, 默认 `0.25`)、`bgm_duck` (`bool`, 默认 `true`)、`fade_ms` (`0..3000`, 默认 `200`)

**刻意不进预设（留在单步/任务层）**：`output_mode`、`scope`、`skip_exported`、`output_name`、`out_dir`。

**动态引用 + 局部覆写解析规则（D8-7a）**：
- `clip.export` 步骤参数可含 `export_preset_id: str` 与 `preset_overrides: dict`（或显式覆写键）：运行时若 `export_preset_id` 存在，以该预设的 18 项作为底板，再按显式覆写键叠加（未改动的键自动跟随最新预设）；若 `export_preset_id` 为空则按步骤自有字段执行（100% 兼容老模式）。
- 同步在 `task_mode.list` 返回体中追加 `export_presets: ClipExportPreset[]`，供 `ModeConfigDialog` 直接消费。

#### B. Electron 主进程更新器 Shell IPC（零新增 sidecar RPC）
- `window.wbDesktop.updater.getState(): Promise<UpdaterState>`
- `window.wbDesktop.updater.check(options?: { manual?: boolean }): Promise<UpdaterState>`
- `window.wbDesktop.updater.download(): Promise<UpdaterState>`
- `window.wbDesktop.updater.cancelDownload(): Promise<UpdaterState>`
- `window.wbDesktop.updater.installAndRestart(): Promise<{ started: boolean; reason?: string }>`
- `window.wbDesktop.updater.openReleasePage(): Promise<void>`
- `window.wbDesktop.updater.revealDownloaded(): Promise<void>`
- 主进程事件广播（经 `wb:event`）：`"updater.state"` 推送 `UpdaterState`（含 `status: "idle" | "checking" | "up_to_date" | "available" | "downloading" | "ready" | "error"`、`currentVersion`、`latestVersion`、`releaseNotes`、`releaseUrl`、`assetName`、`assetKind: "nsis" | "portable"`、`progress`、`bytesDownloaded`、`bytesTotal`、`downloadedPath`、`sha256Verified`、`isPackaged`、`errorMessage`、`checkedAt`）。

---

## 二、四批详细实施计划（Batch 1 → Batch 4）

> **执行铁律**：每批必须「DSH 施工 → AGY 独立读 diff + 实跑端到端闭环 → 出具实测证据 → 停下等用户确认 → 显式 `-- <pathspec>` 本地 commit」。严禁跨批混改。

---

### Batch 1 · P0 止血：下载接续处理模式断链修复、续跑入口与清理 `1x1`

**路由**：DSH `trae-cn/deepseek-v4.1-flash-max`（后端 + 逻辑）+ DSH `trae-cn/minimax-m4`（采集页与素材库入口 UI，小改动可并单由 deepseek 完成后 AGY 核查视觉）

**精确改动清单**：
1. **后端 P0 断链与容错修复**：
   - `video_workbench/workers/batch_worker.py`：
     - `make_batch_handler` 轮询子任务时，改写 `child["project_id"]` 提取逻辑为：`job.get("project_id") or ((job.get("result") or {}).get("project_id") if isinstance(job.get("result"), dict) else None)`，并保留 `reused = bool((job.get("result") or {}).get("reused"))` 写入 `result["items"][i]`；
     - 可选同步在 `download_worker.py` 产出 `project_id` 后通过 `repo` 写回（或保持单一真源由 `batch_worker.py` + `_watch_download` 双方兜底读取，且**必须**给 `task_modes.py::_extract_project_ids` 增加 `status == "succeeded"` 过滤，防止部分失败批次把空项目带进流水线）。
   - `video_workbench/core/task_modes.py`：
     - `_watch_download` 中，若 `result["items"]` 仍缺 `project_id` 但含 `job_id`，增加一层从 `service.jobs.get(child_job_id)["result"]["project_id"]` 的防御兜底；
     - 根据 `result["items"]` 中的 `reused` 标记，对 `reused=True` 的项目调用 `start_for_projects(..., skip_existing=True)`（D7-6b：若单批混合新/旧项目，按项目粒度保护已有产物，或对全部含 `reused` 项目分别按项目传入 `skip_existing`）；
     - 修正当下载完成但 0 个项目成功时，不把 `pipeline.run` 静默标成 `succeeded`，而应清晰标 `failed` / 记录明确错误原因。
   - `video_workbench/app/service.py`：
     - `download_retry_failed`：读取原 `download.batch` 的 `pipeline_id`（及对应 `pipeline.run` payload 里的 `mode_id` / `steps` / `out_dir`），若原下载关联了处理模式，重试批次成功后自动调用 `self.pipelines.start_for_download(...)` 接续原处理模式（D3）；
     - 为 `job.list` 返回的 `download.batch` 快照补充 `pipeline_id` / `pipeline_status` / `pipeline_stage` / `project_ids`（或前端根据 `job.list` 里 `pipeline.run.child_job_ids` 直接关联匹配，优先核查不破坏现有 `job.list` 形状，优先由后端或前端纯函数稳定关联）。
2. **清理 `1x1` 假选项（D7-6a）**：
   - `desktop/src/pages/ClipPage.tsx`：`ASPECTS` 移除 `1x1`；
   - `video_workbench/core/task_modes.py`：`clip.export` 的 `aspect` 选项移除 `("1x1", "方形 1:1")`，并在 `_clip_export_step` 对历史旧配置中的 `"1x1"` 优雅归一化回落 `"16x9"`（并写日志警告），防老配置炸掉；
   - 核查 `desktop/src/pages/clip/clip-logic.ts` 与 `desktop/src/i18n/{zh-CN,en-US*}.ts` 中无用 `1x1` 引用。
3. **采集页与素材库交互补齐（D3 + D7-6c）**：
   - `desktop/src/pages/capture/RecentDownloadsSection.tsx` & `desktop/src/pages/CapturePage.tsx`：
     - 关联展示每条最近下载批次对应的 `pipeline.run` 状态摘要（如「切片 · 第 2/10 步 语音转录 45%」/「切片 · 待挑片确认」/「切片 · 失败」）；
     - 对包含已成功 `project_id` 的下载行提供**「运行处理模式」**按钮（复用 `RunModeDialog`，一键对刚下完的项目续跑或换模式重跑）；
     - **D7-6c**：`enqueueDownload` 与 `importLocal` 提交成功后自动 `setOutDir("")` 重置单次自定义输出目录，防止下次误串目录（并在 `CaptureOutDirBar` 提示「仅本次任务生效」进 Tooltip）。
   - `desktop/src/pages/LibraryPage.tsx`、`desktop/src/panels/library-menu.ts`、`desktop/src/panels/DetailPanel.tsx`：
     - 在素材库右键菜单和项目详情面板补齐「运行处理模式」入口，统一唤起 `RunModeDialog`。
4. **测试补强（补上之前漏测的真实链路）**：
   - `tests/wb/test_batch_worker.py`：新增**真实 `JobManager` + 真实 `download_worker`（仅 mock 底层 downloader）**测试，断言 `download.item` 提交时 `project_id=None` 但完成后 `download.batch` 的 `result["items"][0]["project_id"]` 非空且含 `reused` 标记；
   - `tests/wb/test_pipeline_run_e2e.py`：新增**不 mock `download.batch` 的真实下载 → 处理模式接续端到端测试**（覆盖单集新下触发后续步骤、重复视频 `reused=True` 触发 `skip_existing=True` 保护已有字幕、部分失败只跑成功项、`download.retry_failed` 接续处理模式）；
   - 前端单测补充：最近下载批次与流水线关联、提交后清空 `outDir`、`1x1` 清理校验。

**Batch 1 真实闭环验收门禁**：
- `.venv/Scripts/python.exe -m pytest tests/wb/test_batch_worker.py tests/wb/test_pipeline_run_e2e.py tests/wb/test_task_modes.py -q`
- `.venv/Scripts/ruff.exe check video_workbench/workers/batch_worker.py video_workbench/core/task_modes.py video_workbench/app/service.py tests/wb/test_batch_worker.py tests/wb/test_pipeline_run_e2e.py`
- `cd desktop && npm run typecheck && npm test`
- 静态扫描：`scan_bare_cjk.py --root desktop`（`BARE_CJK_NEW=0`）+ `check_colors.py --root desktop/src`
- **真业务闭环验证**：本地通过 sidecar 真实执行一次 `download.start`（含自定义模式步骤）→ 确认 `download.batch` 产出真实 `project_id` → 确认 `pipeline.run` 真正进入第 1 步（如 `media.proxy` / `transcribe`）而非 `skipped`；前端验证提交后 `outDir` 自动清空、最近下载与素材库右键/详情面板可打开 `RunModeDialog` 并真正拉起 `task_mode.run_projects`。

---

### Batch 2 · 采集页链接粘贴/输入自动解析（D2）

**路由**：DSH `trae-cn/deepseek-v4.1-flash-max`（含前端逻辑与后端 `youtube.py` 小修）

**精确改动清单**：
1. **后端链接识别修复**：
   - `video_workbench/core/youtube.py`：`is_youtube_url` 与 `parse_url` 兼容无协议头的裸域名（如 `youtube.com/watch?v=...`、`youtu.be/...`、`m.youtube.com/...`），解析前自动归一化补 `https://`；避免掉进 B 站 `identify()` 报错。
2. **前端自动解析纯逻辑与状态机**：
   - `desktop/src/pages/capture-logic.ts`：新增纯函数 `looksLikeResolvableUrl(raw: string): boolean`（精确匹配 `BV[0-9A-Za-z]{10}`、`av\d+`、`ep\d+`、`ss\d+`、`md\d+`、`b23\.tv/[0-9A-Za-z]+`、`youtube\.com/(watch|shorts|live|embed|playlist)`、`youtu\.be/`），与后端 `resolver.py` + `youtube.py` 同口径。
   - `desktop/src/pages/CapturePage.tsx`（及同步检查 `desktop/src/panels/CaptureSourcesPanel.tsx`）：
     - 维护 `resolveReqId` ref 与 `lastResolvedUrl` ref；
     - 输入框 `onChange`：只要文本相对上次已解析 URL 发生变化，**立即清空旧 `resolved`、`selected`、`error`、`message`**（彻底杜绝“新 URL + 旧解析表”错配提交）；
     - **粘贴即解析**：输入框 `onPaste` 读取剪贴板文本拼接出即将落入的新值，若命中 `looksLikeResolvableUrl` 立即触发 `resolveUrl(nextText)`（跳过 500ms 等待，且防止后续 `useEffect` 重复发第二次请求）；
     - **键盘编辑防抖**：`useEffect` 监听 `url`，防抖 **500ms**，仅当 `looksLikeResolvableUrl(trimmed)` 为真且不同于 `lastResolvedUrl` 时自动触发 `resolveUrl(trimmed)`；敲一半未匹配特征时不发请求、不报红字；
     - **竞态丢弃**：每次请求分配递增 `reqId`，返回/报错时若 `reqId !== resolveReqId.current` 直接丢弃；
     - **解析态不锁死输入框与无关操作**：把 `resolving` 与 `busy`（下载提交/导入/模式保存）解耦，解析过程中用户仍可继续改 URL 或切换处理模式，新输入立即作废旧解析结果；
     - **手动按钮与文案修复**：保留「解析链接」次级按钮用于任意时候强制重新解析/刷新；修正 `desktop/src/i18n/zh-CN.ts` 的 `capture.parsing` 从 `"解析链接"` 改为 `"解析中…"`（英文同步核对 `"Resolving..."`），并在输入框或结果区呈现清晰的加载态。
3. **测试补强**：
   - `tests/wb/test_youtube.py`（或对应 resolver 单测）：覆盖无协议头 `youtube.com/...`、`youtu.be/...` 识别；
   - `desktop/tests/unit/unit-checks.mjs`：覆盖 `looksLikeResolvableUrl`（含 B站 BV/av/ep/ss/md/b23.tv、带/不带协议头 YouTube、普通半截乱码拦截）；
   - Playwright / 渲染交互闭环：模拟 `paste` 有效链接自动触发 `download.resolve` 并展开结果表、模拟连续两次慢/快请求仅采纳最新 `reqId`、模拟修改 URL 后旧表立即清空。

**Batch 2 真实闭环验收门禁**：
- `.venv/Scripts/python.exe -m pytest tests/wb/test_resolver.py tests/wb/test_youtube.py -q`（按实际文件名运行）
- `cd desktop && npm run typecheck && npm test`
- `scan_bare_cjk.py --root desktop` + `check_colors.py --root desktop/src`
- 真交互验收：在 Electron/Playwright 中粘贴真实 B 站链接（或 mock RPC）验证零点击自动解析出列表并点亮「开始下载」、改字清旧表、手动点「解析链接」可强制刷新。

---

### Batch 3 · 核心重点：共享导出规格预设（1c）+ 切片全量参数对齐 + `ModeConfigDialog` 方案 A 左右分栏重构

**路由**：
- **子阶段 3A（后端契约与执行器）**：DSH `trae-cn/deepseek-v4.1-flash-max`（`reasoningEffort: "max"`）
- **子阶段 3B（前端左右分栏编排器 + 切片台共享预设）**：DSH `trae-cn/minimax-m4`（`reasoningEffort: "max"`）
- **子阶段 3C（视觉盲审 + E2E 闭环）**：全新空白只读 DSH `trae-cn/minimax-m4` 看三皮肤截图打分（≥ 9/10）+ AGY 独立实测业务闭环

**精确改动清单**：
1. **子阶段 3A（后端）**：
   - `video_workbench/config.py`：在 `ClipConfig` 下新增 `export_presets: list[dict[str, Any]] = field(default_factory=list)`，补齐配置校验与老配置零破坏加载。
   - 新增模块（或归口至 `video_workbench/core/clip_presets.py`）：
     - 权威定义 18 项预设字段默认值、合法范围校验、`BUILTIN_CLIP_EXPORT_PRESETS`（2 套只读内置：`cep_builtin_bili_longform` 横屏录播精剪、`cep_builtin_short_vertical` 竖屏高光成片）；
     - 统一合并函数 `resolve_clip_export_params(step_params, presets, clip_cfg)`：解析 `export_preset_id` + 局部覆写 → 完整 18 项生效值；处理已删 `style_id` 回落默认并附 `notes`；校验非空 `bgm` 路径存在性（缺失抛 `WBError("NOT_FOUND", ...)`）。
   - `video_workbench/app/service.py` & `tests/wb/rpc_baseline.txt`：
     - 注册 `clip.export_preset.list`、`clip.export_preset.save`、`clip.export_preset.delete`（删除时自动扫描 `cfg.app.task_modes` 把引用了该预设的步骤回填快照并持久化 `workbench.json`，返回 `migrated_modes`）；
     - 扩展 `task_mode_list()` 返回 `export_presets`；
     - 同步更新 `tests/wb/rpc_baseline.txt`（171 → 174）。
   - `video_workbench/core/task_modes.py`：
     - 补齐 `MODULE_SPECS` 中切片全量参数（D4）：
       - `clip.focus`：`enhance` (`bool`, 默认 `True`)、`subject` (`text`, 底层折叠)
       - `clip.analyze`：补充 `count` (`number`, 1..50, 空跟随设置)、`refine` (`select`: 跟随设置/开/关)
       - `clip.compact`：补充 `min_keep_sec` (`number`, 1..300, 空跟随设置)、`min_cut_gap_sec` (`number`, 0..60, 空跟随设置)
       - `clip.highlights`：补充 `count` (`number`, 1..10, 默认 5)、`refine` (`select`: 跟随设置/开/关)
       - `clip.copy`：补充 `regenerate` (`bool`, 默认 `False`)
       - `clip.export`：补充 `export_preset_id` (`export_preset`)、`vertical_mode` 补齐 `("blur", "背景模糊")`、`crop_x` (`range`, 0..100, 默认 50)、`hud_mode`、`hud_style`、`hud_position`、`hud_duration_sec` (`number`, 3..10, step 0.5, 默认 4)、`bgm` (`file_audio`)、`bgm_volume` (`range`, 0..100, 默认 25)、`bgm_duck` (`bool`, 默认 `True`)、`fade_ms` (`number`, 0..3000, step 50, 默认 200)、`skip_exported` (`bool`, 默认 `False`)、`output_name` (`text`, 默认 `""`)
     - 升级所有对应执行器（`_focus`、`_analyze_clips`、`_clip_compact_batch`、`_clip_highlights_batch`、`_clip_copy_batch`、`_clip_export_step`）真实透传上述全部参数（特别是 `_clip_export_step` 走 `resolve_clip_export_params` 并把 `hud_*`、`bgm*`、`crop_x`、`fade_ms`、`skip_exported`、`output_name` 全量传给 `clip_export_batch` / `clip_export_merged`）；
     - 旧 `video_workbench/web/js/pages/newtask.js` 保持对新 param `kind`（`number` / `range` / `text` / `file_audio` / `export_preset`）安全降级不报错。
2. **子阶段 3B（前端 · 严格对照已确认交互 Demo 与 `DESIGN.md`）**：
   - `desktop/shared/ipc-contract.ts`：新增 `ClipExportPreset`、`ClipExportPresetConfig` 及 3 条 RPC 类型，扩展 `TaskModeParamSpec` 的 `kind`（支持 `number` / `range` / `text` / `file_audio` / `export_preset`）与 `TaskModeListResult.export_presets`。
   - `desktop/src/pages/capture/ModeConfigDialog.tsx` + `desktop/src/pages/capture-logic.ts` + `desktop/src/styles/business-pages.css`（及拆分子组件防单文件膨胀，如 `StepInspector.tsx`、`AddStepPopover.tsx`、`ClipExportStepForm.tsx`）：
     - **方案 A 左右分栏骨架**（弹窗宽度 `min(960px, calc(100vw - 48px))`，1100×720 最小窗零横向溢出）：
       - **左栏（~41% · 流程轨）**：定高步骤卡（拖拽手柄 + `序号. 模块名` + 人工标签 + 1 行动态规格摘要 + 上移/下移/移除），顶部 `+ 添加步骤` 分类弹出菜单（4 分组，取代底部常驻 22 按钮墙）；保留指针拖拽与键盘 `ArrowUp/Down` 排序及依赖校验。
       - **右栏（~59% · 选中步骤检查器）**：按分组渲染选中步骤参数；`clip.export` 严格实现**条件显隐**（非 `9x16` 隐藏竖屏构图；`subtitle_mode === "none"` 隐藏样式与去标点、`soft` 隐藏样式；`!hud_enabled` 折叠 HUD 4 项与迷你实时预览；无 `bgm` 隐藏音量/闪避/淡入淡出；`merged` 显示 `output_name` 隐藏 `skip_exported`；开启 HUD/响度/章节自动锁定 `precise`；`9x16 + follow` 缺 `clip.focus` 展示内联护栏 + 一键补齐）；底层微调（去水 `min_keep_sec`/`min_cut_gap_sec`、分析 `mode`/`count`/`refine`）默认折叠。
       - `clip.export` 检查器顶部接入**共享导出规格预设选择器**（支持选预设动态引用、一键「保存为新预设 / 更新当前预设」、修改任一项自动标「已局部覆写（N项）」+「恢复跟随预设」）。
   - `desktop/src/pages/ClipPage.tsx`（及导出 Tab 顶部预设条组件）：
     - 在切片台「导出与交付」Tab 顶部接入同一套 `clip.export_preset.*` 预设选择器 + 「保存当前配置为预设 / 更新预设 / 删除预设」，实现与处理模式 100% 同源复用。
   - **既有 E2E 选择器对齐**：同步检查并更新 `desktop/e2e/*/run.mjs` 与 `run.py` 中对旧 `capture-mode-pool` / `capture-step-advanced-*` 的 8 处断言，使新旧测试全部绿灯且选择器语义清晰。
   - 双语 `zh-CN.ts` 与 `en-US*.ts` 全部同步补齐，零裸中文。

**Batch 3 真实闭环验收门禁**：
- `.venv/Scripts/python.exe -m pytest tests/wb/test_task_modes.py tests/wb/test_rpc_baseline.py tests/wb/test_clip_presets.py -q`
- `.venv/Scripts/ruff.exe check video_workbench/ tests/wb/`
- `cd desktop && npm run typecheck && npm test`
- `python desktop/e2e/phase2/scan_bare_cjk.py --root desktop`（`BARE_CJK_NEW=0`）
- `python scripts/check_colors.py --root desktop/src`（0 违规）
- **三皮肤真实截图 + 空白上下文 `minimax-m4` 盲审**：截取 `1100×720` 与 `1440×900` 下 `studio / ark / exhibition` 三皮肤的 `ModeConfigDialog`（分别展开 `clip.export` 16:9+HUD、9:16+follow+BGM、`+ 添加步骤` 弹层）及切片台预设条截图（落 `tmp_path`），由全新空白只读 `minimax-m4` 按 `DESIGN.md` 盲审至 ≥ 9/10。
- **端到端业务闭环**：① 切片台保存自定义导出预设 → ② `ModeConfigDialog` 选中该预设保存模式 → ③ 在切片台修改该预设（改 HUD 风格）→ ④ 触发流水线验证 `clip.export` 真实按修改后的 HUD 风格透传参数导出 → ⑤ 删除该预设验证老模式自动回填快照不断裂。

---

### Batch 4 · 轻量自研检查更新与自动更新（D1 + D6 + D9）

**路由**：DSH `trae-cn/deepseek-v4.1-flash-max`（Electron 主进程更新器 + IPC + 单测）+ DSH `trae-cn/minimax-m4`（顶栏微提示点 + 关于页更新卡 + 设置开关 UI 与盲审）

**精确改动清单**：
1. **Electron 主进程轻量更新器（零新增 npm 运行时依赖，零裸中文）**：
   - 新增 `desktop/electron/updater.ts`：
     - **版本源**：GitHub Releases API `https://api.github.com/repos/cunnak/sublate/releases/latest`（仅正式版，忽略 `draft`/`prerelease`），使用 Electron `net.request` / `session` 或解析应用设置中的 `download.proxy` 代理发起请求（超时 15s）；
     - **版本比对**：纯函数 semver 比较（支持 `v1.5.2` → `1.6.0`），过滤 `<= currentVersion`；
     - **安装包识别**：检测当前运行形态（NSIS 安装版 vs 便携版：如安装目录含 `Uninstall Sublate.exe` 或 `process.execPath` 路径特征判定 `nsis` / `portable`），自动匹配 Release 资产 `Sublate-Setup-{ver}-win-x64.exe` 或 `Sublate-{ver}-win-x64-portable.zip` 以及 `SHA256SUMS.txt`；
     - **流式下载与强校验**：下载到 `path.join(app.getPath("userData"), "updates", version)`（支持取消与实时进度广播），下载完先拉取 `SHA256SUMS.txt` 解析目标文件名对应 hash，用 `node:crypto` 计算本地 SHA-256 逐字节核验；**哈希缺失或不匹配一律删除坏文件并报错，绝不执行未校验文件**；
     - **安全安装衔接（规避 `installer.nsh` 进程拦截）**：
       - 若 `!app.isPackaged`（开发态）：允许检查更新、查看版本与更新日志，但 `installAndRestart` 明确返回 `dev_mode_blocked` 禁止原地自覆盖；
       - 若 `assetKind === "portable"`：打开并选中已校验的 ZIP 文件（`shell.showItemInFolder`），提示用户解压覆盖；
       - 若 `assetKind === "nsis"`：生成一个极简独立临时 PowerShell/CMD 守护脚本（`detached: true, windowsHide: true`），轮询等待当前 `Sublate.exe`（PID）与 `VideoWorkbenchSidecar.exe` 均彻底退出（最多等待 30s），确认退出后启动已校验的 `Sublate-Setup-{ver}-win-x64.exe` 标准向导；主进程随后触发优雅退出（`app.quit()` → 走现有 `app.shutdown` 与 `JobObjectKeeper` 清理 sidecar）。
     - **启动静默检查**：`app.isPackaged` 或开启自动检查时，启动后延迟 5 秒且距上次检查 ≥ 24 小时才静默检查一次；检查失败静默记录日志，不弹错误打扰用户。
   - `desktop/electron/shell-ipc.ts`、`desktop/electron/preload.ts`、`desktop/electron/main.ts`、`desktop/electron/i18n.ts`：
     - 接入 `updater:*` IPC 通道与 `"updater.state"` 事件广播；主进程所有提示词走 `desktop/electron/i18n.ts` 字典（守住 `scan_bare_cjk.py --electron` 硬零）；
     - 从 sidecar `app.settings.get` 读取 `download.proxy`（如有）供主进程更新请求复用。
2. **渲染层 UI（克制、零启动弹窗、三皮肤 + 双语）**：
   - `desktop/src/components/TitleBar.tsx`：当 `updater.status === "available" || "ready"` 时，在顶栏已有信息/关于按钮上叠一枚极克制的语义提示点（无动画、无横幅挤压），悬停显示「发现新版本 vX.Y.Z」，点击直达关于页更新区。
   - `desktop/src/pages/settings/AboutSection.tsx`：新增「软件更新」卡片（复用 `about__card` / `styles__card`）：
     - 显示当前版本、上次检查时间、「检查更新」按钮；
     - 发现新版时展示版本号、折叠/限高更新日志、下载进度条 + 取消按钮、SHA-256 校验通过标记；
     - 校验就绪后：NSIS 版显示「退出并安装更新」（若底栏 `jobsRunning > 0` 先弹二次确认 Dialog 防误杀长任务，D9-8a）；便携版显示「定位安装包」；
     - 任何网络失败均清晰展示原因并提供「在浏览器打开 GitHub Release」兜底按钮（D6-5c）。
   - `desktop/src/pages/settings/SettingsPage.tsx`（常规/关于设置区）：新增「启动时自动检查更新」开关（默认开启，持久化到 `desktop_prefs`）。
3. **测试与门禁**：
   - `desktop/tests/unit/updater.test.mjs`（或并入 `unit-checks.mjs`）：单测 semver 比较、资产与 `SHA256SUMS.txt` 解析、哈希不匹配拒装、24h 节流、开发态拦截、本地 HTTP mock server 真实走通「检查 → 下载 → SHA-256 校验成功 / 篡改拦截」全链路！
   - 验证 `desktop/package.json` `dependencies` 仍为 `{}`、`desktop/electron-builder.yml` 零退化；
   - `scan_bare_cjk.py --root desktop` 与 `--electron` 均 PASS、`check_colors.py` 0 违规；
   - 空白上下文 `minimax-m4` 盲审顶栏微提示点与关于页更新卡（三皮肤 + 有新版/下载中/失败态）。

---

## 三、总收官验收（全部 4 批合并后）

1. 串行跑一次全量后端回归（独占单进程）：`.venv/Scripts/python.exe -m pytest tests/wb -q`
2. 跑一次前端完整构建与检查：`cd desktop && npm run typecheck && npm test && npm run build`
3. 跑全套仓库门禁：`scan_bare_cjk.py`（含 `--electron`）、`scan_preburial.py`、`check_colors.py`（三面）、`scan_privacy.py --strict`、`ruff check .`。
4. 如小村要求发版：更新 `CHANGELOG.md` / 版本号、打 `v1.6.0` tag 触发 `.github/workflows/build-windows.yml` 生成 GitHub Release（未获明确指令前不执行 `git push` 或打 tag）。
