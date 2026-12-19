# Sublate vs VideoWorkbench 全模块对齐与缺陷清零 · 决策记录

> 状态：已全部确认封板（#1 – #21）。
> 拷打强度：3 档（细问：检查目标、约束、取舍与默认假设）。
> 记录方式：结论 + 理由。
> 完整摸底依据：2026-12-08 全仓 150 后端 RPC / 旧版 `video_workbench/web/js` / 新版 `desktop/src` 对比审计。

---

## 已确认决策

| 编号 | 模块 | 议题 | 结论 | 理由 |
|---|---|---|---|---|
| **#1** | 合并导出 | 「字幕」下拉框与「编码」单选壳 | **选 A：移除假「字幕」下拉框，同步清理「编码」单选空壳** | `MergePage.tsx` 未传 `subtitle_mode`、后端 `merger.py` 不支持合并阶段烧字幕，且合并页无字幕来源输入；合并页回归纯视频拼接（对齐旧版 `merge.js`），避免误导性假控件。「合并 → 转录 → 烧硬字幕」走 #2 恢复后的新建采集流水线，单视频烧硬字幕走字幕台导出。 |
| **#2** | 新建采集 | 恢复旧版「新建任务」三件套 | **选 1A + 2A：保留双 Tab + 共用模式/输出目录/待合并区，一次性完整迁回** | 1A 保留新版双 Tab 拖放预检与 YouTube 自动字幕优势，同时切 Tab 不丢模式/输出目录/待合并清单；2A 一次性补齐 `task_mode.*` 7 个 RPC、模式配置器弹窗、`out_dir` 透传、实时 `merge.preflight` 与 `WbEventMap`/sidecar 事件桥接，彻底打通录播一条龙。 |
| **#3** | 字幕台 / 素材库 | 补齐语音转录触发入口（`transcribe.start`） | **选 1A + 2B：字幕台 + 素材库双入口，支持临时选语言与 ASR 模型** | 字幕台空态直接开转、已有字幕支持二次确认重转录且跑完自动刷新；素材库支持单条与批量勾选转录；转录参数同时支持选语言（默认自动）和临时切换 ASR 模型（默认跟随全局设置，不改全局配置）。 |
| **#4** | 素材库 / 字幕台 | 代理按钮文案与 `new` 阶段英文露出 | **照做：改为「生成/清理预览代理」+ tooltip，补全 `new` 等阶段中文映射** | 消除“网络代理”误解，明确代理仅用于 720p 流畅预览不影响最终画质；消除素材库阶段列未汉化的裸英文 `new`。 |
| **#5** | 字幕台 | 保存静默抹掉 `words` 与 `key` | **P0 必修：保存时完整透传原 segment 所有扩展字段** | `SubtitlePage.tsx` 当前只保留 `id/start_ms/end_ms/text`，点保存会永久毁掉词级时间戳（导致智能断句退化）及侧边面板的重点标记 `key`。 |
| **#6** | 字幕台 | AI 优化与 AI 翻译死路径 | **选 A：完整复刻旧版审核闭环（含优化可选自动应用、修 `seg_id` 错参）** | 后端 `pending_optimize` / `subtitle.translation` / `apply` / `dismiss` 完好且 D16 已签契约；带 diff 勾选与逐条校对可避免 AI 改错专有名词直接覆写，同时提供「自动应用」选项兼顾省事。 |
| **#7** | 合并导出 | 必败的「加入导出队列」按钮与陈旧 `mergeOutput` | **选 A：移除合并页「加入导出队列」按钮，清理坏路径与陈旧状态** | `merge.start` 本身已走后台 `heavy` 串行池排队，无需与 `export.queue` 维护两套重复合并执行器；同时消除改路径不清空旧 `mergeOutput` 的隐患。 |
| **#8** | 字幕台 | AI 智能断句与优化回滚 | **选 A：全部补回（`subtitle.split*` 完整闭环 + `subtitle.rollback`）** | 后端与 D16 契约齐备；长录播 ASR 后强依赖智能断句切长句，回滚为误改安全网。 |
| **#9** | 字幕台 | 导出高级参数 + 3 个显性 Bug + 编辑体验 | **选 A：一次补透（3 个 Bug + 导出高级参数/打开目录 + 查找替换/自动保存/播放头切分/快捷键）** | 均落在 `SubtitlePage.tsx` 同一模块，合并一次改透避免多轮反复碰大文件；彻底修掉过滤态越界合并、QC 恒显示 `—`、历史栈不同步与空格式不拦截。 |
| **#10** | 字幕样式 | 恢复 `styles.js`（11 个 `style.*` RPC）及入口位置 | **选 1A + 2A：完整恢复样式编辑与双模式预览；挂设置页「字幕样式」Tab + 字幕台导出区项目覆写入口** | 后端 11 个 `style.*` 完好，完整保留硬字幕样式控制力（ASS/圆角背景/双语/导入导出/精确渲染），同时不新增第 7 个顶栏 Tab，守住 D17 与 1100×720 顶栏防线。 |
| **#11** | 设置页 | 6 组缩水配置补齐范围 | **选 A：1–6 全量补齐（术语表、字幕缓存与并发、ASR 硬件/CUDA/VAD、LLM 高级参数与按任务分派、下载后端/并发、诊断日志与可编辑项）** | 后端配置与 RPC 全在，且 `max_tokens`、术语表、字幕并发均为高频实测刚需；低频高级项默认折叠收纳，兼顾完整度与界面整洁。 |
| **#12** | 总结台 | 吞错竞态修复 + 结构化笔记/合集总览/差异展示 | **选 A：4 项 Bug 修复 + 全量对齐旧版（5 小节结构化渲染、合集总览 `role/model` 与版本历史、差异说明、模型跟随设置）** | 避免丢弃后端已生成的 `one_line / key_points / timeline / caution` 与合集总览历史；同步消除 `job.finished` 吞错竞态与重复提交隐患。 |
| **#13** | 总结台·发布 | 补齐 4 个核心操作与防 Delta JSON 回显 | **选 A：全量补齐（`resolve_video / regenerate / delete / withdraw` + 复制纯文本 + 安全提取 Delta 文本）** | 后端 4 个接口都在；发前核验 B 站视频号与撤回为防错发刚需，并消除旧草稿吐出原始 Delta JSON 的隐患。 |
| **#14** | 合并导出 | 打开成片目录 / 合并历史 / 预检差异详情 | **选 A：全部补齐（输出路径与 `merge.reveal_output`、合并历史 `merge.list`、预检差异详情表、改规格清预检、进度跟踪）** | `merge.list` 已在 D16 签契约，配合 #1/#7 清理后合并页彻底对齐旧版且零假控件。 |
| **#15** | 切片台 | 批量视频导出 / 导出历史 / NLE 打开目录与微调 | **选 A：全部补齐（`clip.export.batch`、`clip.exports` 分组历史、NLE 轮询/路径/打开目录、候选状态标记与逐帧微调）** | D16 已签契约，解决多选勾选只能交付 NLE 不能批量导出视频的半残状态。 |
| **#16** | 切片台 | 高级成片四件套（竖屏主体追踪 / BGM / 封面 / 文案） | **选 A：全部迁回（排在后期独立批次）** | 完整保留 Sublate 切片台独立直出短视频成片的能力（`clip.focus.*`、BGM 与闪避、`clip.cover.*`、`clip.copy.*`），与旧版 `clips.js` 零能力退化。 |
| **#17** | 任务中心 | 事件推送、父子流水线折叠抽屉、行内操作与真 Demo | **选 A：全量恢复（`job.created/updated` 实时同步 + 父子流水线折叠/单步重试/去确认合并 + 行内取消/重试 + 真 `job.demo.submit`）** | 与 #2 `task_mode` 流水线强配套，避免裸子任务刷屏并消除 2.5s 无条件全量轮询。 |
| **#18** | 素材库 | 2 个 Bug + 分页/刷新/分组树/缩略图/缺失标红等 | **选 A：全量补齐（修侧边面板归档右键与拖放计数 Bug + 分页 + `library.changed` 自动刷新 + 工具栏导入/打开媒体目录 + 阶段计数 Chips + 分组树 + 缩略图 + 缺失标红）** | 素材规模过百后显著提升检索效率，并彻底消除侧边面板与主表的状态分裂。 |
| **#19** | 新建采集 | 默认画质同步 + 下载批次历史与分后端失败重试 | **选 A：全部补齐（同步 `download.quality` + 最近 `download.batch` 列表 + `download.backends` / `download.retry_failed`）** | 合集下载单 P 失败时可原地切换后端重试，免去在任务中心翻找。 |
| **#20** | 全局工作区 | `stages.ts` 残留 `placeholder` 面板 | **选 A：接实（`capture.sources` / `capture.queue` 接真实组件，`summary.outline` 接总结大纲导航）** | 清零自定义布局中的空壳面板，同时提供长笔记大纲目录导航。 |
| **#21** | 执行与交付 | 实施节奏与协作模式 | **选 A：分 6 批实施，DSH 分阶段落地 + AGY 独立审查与真窗验收 + 每批经用户确认后 Git commit** | 控制单批改动面与审查质量，避免重演 M6 单轮塞入 8 个页面导致的空壳化。 |

---

## 防复发四条硬门禁（针对 M6 “后端在、前端空壳”根因）

1. **单批窄域**：每批只做 1–2 个强关联模块，禁止单轮塞入多页面大包。
2. **RPC 消费清零锁**：每批开工列清本批必须接通的后端 RPC 名单，验收时用脚本核验全量调用数 > 0 且无空壳参数。
3. **后端 Params + 旧版对照**：新增/迁移的每个 UI 控件必须对照后端 `service.py` 真实参数模型与旧版 `video_workbench/web/js` 状态机，禁止凭一句话需求臆造控件。
4. **真业务闭环断言**：验收不仅测渲染/截图/零报错，必须覆盖核心业务状态变化（如字幕保存保留 `words/key`、优化/翻译 `apply` 后落库变化、转录触发真实 `transcribe.start`、合并无假控件）。

---

## 初步分批蓝图（供下一阶段细化 `plan`）

- **批次 1（P0 自动化主线）**：#2 新建采集（`task_mode.*` / `out_dir` / 待合并清单 / 事件桥）+ #19 默认画质与下载批次重试 + #17 任务中心（事件推送 + 父子流水线折叠 + 行内操作 + 真 Demo）。
- **批次 2（P0 字幕台闭环 + 转录）**：#3 语音转录双入口（字幕台 + 素材库，含临时选语言与模型）+ #5 保存透传防丢 `words/key` + #6 AI 优化/翻译审核落盘闭环 + #8 智能断句与回滚 + #9 字幕导出高级参数、3 个 Bug 与编辑增强。
- **批次 3（合并导出清理 + 素材库全量）**：#1 合并页删假字幕/编码壳 + #7 删必败导出队列 + #14 合并页打开目录/历史/差异详情 + #4 预览代理文案与 `new` 阶段汉化 + #18 素材库 2 个 Bug 与分页/刷新/分组树/缩略图/缺失标红。
- **批次 4（字幕样式 + 设置页全量）**：#10 字幕样式管理与双模式预览（设置页 Tab + 字幕台项目覆写入口）+ #11 设置页 6 组配置全量补齐（术语表、字幕并发与缓存、ASR CUDA/设备/VAD、LLM 高级与任务分派、下载后端、诊断日志与可编辑项）。
- **批次 5（总结台 + 发布全量）**：#12 总结台吞错修复 + 5 小节结构化渲染 + 合集总览历史与 `role/model` + 差异说明 + 切页重接 + #13 发布面板 4 操作与防 Delta JSON 回显。
- **批次 6（切片台全量 + 占位清零 + 打包发布）**：#15 切片批量导出/历史/NLE 打开目录与微调 + #16 竖屏主体追踪/BGM/封面/文案 + #20 接实 3 个 `placeholder` 面板 + 全量离线回归/真窗验收/打包发布。

---

## 批次 1 施工冻结：纯类型 IPC 契约增量（同步记入 `decisions-desktop-pro-redesign.md` D18）

> 日期：2026-12-09。适用范围：批次 1（#2 新建采集、#19 默认画质与下载批次重试、#17 任务中心）。
> **零后端改动、零新增 RPC 方法、零修改 `desktop/electron/**`**：以下全部为后端 `video_workbench/app/service.py` 与 `events.py`/`task_modes.py` 已真实注册/发射的通道，仅补齐 `desktop/shared/ipc-contract.ts` 的 TypeScript 类型层。

1. **`WbRpcMethodMap` 纯类型增补（8 条，后端均已注册）**：
   - `task_mode.list`: `params: undefined`, `result: TaskModeListResult`（`modes`, `active_id`, `modules`, `roles`）
   - `task_mode.select`: `params: { mode_id: string }`, `result: TaskModeListResult`
   - `task_mode.save`: `params: { id?: string; name?: string; steps?: TaskModeStep[] | null }`, `result: TaskModeListResult & { mode: { id: string; name: string; steps: TaskModeStep[] } }`
   - `task_mode.delete`: `params: { id: string }`, `result: TaskModeListResult & { deleted: string }`
   - `task_mode.pending_merges`: `params: undefined`, `result: PendingMergesResult`（`items`, `pending`, `count`）
   - `task_mode.confirm_merge`: `params: { pending_id?: string; paths?: string[]; mode?: string; title?: string; post_steps?: TaskModeStep[] | null; out_dir?: string }`, `result: { pending_id: string; job: WbJobSnapshot; started: boolean; pipeline_id?: string }`
   - `task_mode.cancel_merge`: `params: { pending_id: string }`, `result: PendingMergesResult & { canceled: string }`
   - `download.retry_failed`: `params: { id: string; backend?: string }`, `result: { job: WbJobSnapshot; count: number }`
   - 修正 `job.retry` 返回类型兼容：`WbJobSnapshot | { pipeline_id: string; resumed_from: string; projects: string[]; skipped: string[]; inherited: Array<{ project_id: string; module: string }> }`（父任务 `pipeline.run` 续跑返回摘要对象，子任务返回 `WbJobSnapshot`）。
2. **`WbEventMap` 纯类型增补（4 条，sidecar 与 Electron 主进程均已无过滤透传）**：
   - `job.finished`: `{ id: string; status: string; stage?: string | null; progress?: number; result?: JsonValue; error?: JsonObject | null; error_code?: string | null; error_message?: string | null; job?: WbJobSnapshot }`
   - `task_mode.progress`: `{ project_id: string; mode_id: string; module: string; label: string; index: number; total: number; status: string; message: string }`
   - `task_mode.waiting_merge`: `{ pending: PendingMergeItem }`
   - `task_mode.pending_merges`: `PendingMergesResult`
3. **批次 1 RPC 消费清零锁名单（验收必须全部 > 0 调用且有端到端业务闭环断言）**：
   - `task_mode.list`, `task_mode.select`, `task_mode.save`, `task_mode.delete`, `task_mode.pending_merges`, `task_mode.confirm_merge`, `task_mode.cancel_merge`
   - `merge.preflight`（采集页待合并区实时预检）
   - `download.backends`, `download.retry_failed`, `app.settings.get`（采集页同步 `download.quality` 默认画质）
   - `download.start`（透传 `mode_id`, `steps`, `out_dir`）, `import.local`（透传 `mode_id`, `steps`, `out_dir`）
   - `job.list`, `job.cancel`, `job.retry`, `job.demo.submit`（真实 RPC，不再本地伪造 demo 对象）

---

## 批次 2 施工冻结：纯类型 IPC 契约增量（同步记入 `decisions-desktop-pro-redesign.md` D19）

> 日期：2026-12-09。适用范围：批次 2（#3 语音转录双入口、#5 保存防丢 `words/key`、#6 AI 优化与翻译审核闭环、#8 智能断句与回滚、#9 字幕导出高级参数 + 显性 Bug 清零 + 编辑体验）。
> **方案 A（已拍板）：零 Python 后端改动、零新增 RPC 方法、零修改 `desktop/electron/**`**。关于 `transcriber.py` 两条既有边界（全局语言固定时传 `""` 沿用全局；同 `(model, language, vad, word_timestamps)` 重转录命中缓存），前端转录弹窗明示「跟随全局设置」与缓存提示，不改后端。

1. **`WbRpcMethodMap` 纯类型增补（3 条，后端均已注册）**：
   - `transcribe.languages`: `params: undefined`, `result: TranscribeLanguagesResult`（`common`, `all`, `current`, `count`）
   - `subtitle.reveal_export`: `params: { path: string }`, `result: { path: string }`
   - `style.list`: `params: undefined`, `result: StyleListResult`（`items`, `active_id`, `default_id`；供字幕台导出选择 `style_id`，全量 11 条 `style.*` 样式编辑归批次 4 #10）
2. **结构化类型细化（向后兼容 `JsonObject`）**：
   - `SubtitleSegmentPayload`：保留 `id`, `start_ms`, `end_ms`, `text`, `words?`, `key?` 及 `[k: string]: JsonValue | undefined` 透传；
   - `SubtitleQcIssue`（`kind`, `level`, `segment_ids`, `message`）、`SubtitleStats`、`SubtitlePendingOptimize`、`SubtitlePendingSplit`、`SubtitleTranslationEntry`、`SubtitleExportResult`、`TranscribeModelsResult`。
   - 特别锁定后端真实参数名：`subtitle.rollback` 参数为 `{ id: string }`（非 `project_id`）；`subtitle.optimize` 局部优化参数为 `segment_ids: string[]`（修复 `SubtitleTablePanel.tsx` 的错参 `seg_id`）；`subtitle.export` 同步模式（`mode === "none"`）不返回 `job`。
3. **批次 2 RPC 消费清零锁名单（19 条，验收必须全部在 `desktop/src/**` 调用点 > 0 且覆盖业务闭环断言）**：
   - `transcribe.start`, `transcribe.models`, `transcribe.languages`
   - `subtitle.get`, `subtitle.save`, `subtitle.op`
   - `subtitle.optimize`, `subtitle.optimize.apply`, `subtitle.optimize.dismiss`, `subtitle.rollback`
   - `subtitle.translate`, `subtitle.translation`, `subtitle.translation.apply`
   - `subtitle.split`, `subtitle.split.apply`, `subtitle.split.dismiss`
   - `subtitle.export`, `subtitle.reveal_export`, `style.list`

---

## 批次 3 施工冻结：纯类型 IPC 契约增量与方案 A1（同步记入 `decisions-desktop-pro-redesign.md` D20）

> 日期：2026-12-09。适用范围：批次 3（#1 合并页删假字幕/编码壳、#7 删必败导出队列与陈旧 `mergeOutput`、#14 合并页打开成片目录/历史/差异详情/进度、#4 预览代理文案与 tooltip + `new`/`subtitle` 全阶段汉化、#18 素材库 2+5 项 Bug 清零 + 分页/事件自动刷新/工具栏导入与打开媒体目录/阶段计数 Chips/分组树/缩略图/缺失标红 + 侧边面板右键对齐）。
> **方案 A1（已拍板）：零 Python 后端改动、零新增 RPC 方法、零修改 `desktop/electron/**`**。仅在 `desktop/index.html` 的 CSP `img-src` 补 `wb-media:`，并由 `LibraryPage` 挂载时调一次既有 `app.info` 触发 `media_root` 白名单放行。

1. **`WbRpcMethodMap` 纯类型增补（3 条，后端均已注册）**：
   - `merge.reveal_output`: `params: { merge_id?: string }`, `result: { path: string }`（只认 `merge_id`，不传路径）
   - `fs.media`: `params: undefined`, `result: { path: string; exists?: boolean }`
   - `fs.reveal`: `params: { path: string }`, `result: { path: string }`
2. **关键契约与既有 Bug 锁定（严禁重踩）**：
   - `merge.start` 的 `out_dir`：未通过 `fs.pick({ kind: "dir" })` 手选目录时必须传 `out_dir: ""`（由后端自动建 `<parent>/merge`），严禁把 `preflight.output.dir` 回填后原样传给 `merge.start`（触发后端 `_resolve_manual_out_dir` 校验失败）。
   - `library.list` 排序枚举只允许后端真实 `SORTS`（`created_desc` / `created_asc` / `collection_index` / `title`），禁止再发 `title_asc` / `duration_desc`。
   - 归档状态只认 `Boolean(raw.archived_at)`（后端无 `archived` 布尔字段）；全阶段枚举对齐 `stages.py` 8 阶段（含 `new: 待转录`、`subtitle: 有字幕`）。
   - 拖放/工具栏导入完整展示 `imported` / `skipped` / `failed` 三类计数，不再把重复文件误报为「已导入 0 个素材」。
   - 既有静态防线保留：`MergePage.tsx` 保留 `callRawRpc("fs.pick", { kind: "files" })`、`callRawRpc("fs.pick", { kind: "dir" })`、`merge-size-pair` / `merge-width` / `merge-height`；`LibraryPage.tsx` 保留 `export function assetKindLabel`、`library-table` 5/6 列宽、空态 `library-empty` / `library-import-demo`、`library-transcribe-detail`。
3. **批次 3 RPC 消费清零锁名单（16 条，验收必须全部在 `desktop/src/**` 调用点 > 0 且覆盖业务闭环断言）**：
   - 合并导出（5 条）：`merge.sources`, `merge.preflight`, `merge.start`, `merge.list`, `merge.reveal_output`
   - 素材库与代理（8 条）：`library.list`, `library.get`, `library.archive`, `library.delete_preview`, `library.delete_many`, `media.proxy.status`, `media.proxy.ensure`, `media.proxy.clear`
   - 导入、目录与白名单（3 条）：`import.local`, `fs.media`, `fs.reveal`（配合 `fs.pick` 与 `app.info`）

---

## 批次 4 施工冻结：纯类型 IPC 契约增量与方案 1A + 2A（同步记入 `decisions-desktop-pro-redesign.md` D21）

> 日期：2026-12-09。适用范围：批次 4（#10 字幕样式完整管理与双模式预览：设置页「字幕样式」Tab + 字幕台项目级覆写弹窗；#11 设置页 6 组配置全量补齐：术语表、字幕并发/缓存与笔记缓存、ASR 硬件 CUDA/设备/精度/VAD/模型管理、LLM 供应商全字段与本机探测/高级参数/默认角色与提示词清单/8 项按任务分派、下载后端探测/编码/并发/目录模板/高级项、存储路径与保留天数可编辑 + 诊断包与最近日志查看复制）。
> **方案 1A + 2A（已拍板）**：零 Python 后端改动、零新增 RPC 方法、零修改 `desktop/electron/**`、零修改 `desktop/index.html`；设置页从 7 Tab 扩至 9 Tab（新增 `settings-tab-styles` 与 `settings-tab-subtitle`），D17 顶栏 6 阶段严格不动。

1. **`WbRpcMethodMap` 纯类型增补（23 条既有后端 RPC + 3 条签名修正）**：
   - 字幕样式（10 条 + 修正 `style.list` 返回项数组与完整 `StyleV2` 结构）：`style.get`, `style.save`, `style.delete`, `style.import`, `style.export`, `style.fonts`, `style.render`, `style.effective.get`, `style.effective.put`, `style.effective.reset`。
   - 术语表与缓存（6 条）：`glossary.get`, `glossary.put`, `glossary.import_csv`, `glossary.export_csv`, `subtitle.cache.stats`, `subtitle.cache.clear`。
   - 笔记缓存与提示词（2 条）：`summary.notes.clear`, `summary.prompt.list`。
   - ASR 模型与 CUDA（3 条）：`transcribe.model.download`, `transcribe.model.remove`, `transcribe.cuda.install`。
   - LLM 与日志（2 条 + 放宽 `llm.models`/`llm.test` 可选入参对象）：`llm.local.probe`, `app.log_tail`。
2. **关键契约、守卫与防踩坑锁定**：
   - **色彩禁令（`check_colors.py`）**：`.ts/.tsx` 严禁出现 `#HEX`/`rgb()`/`rgba()`/`hsl()` 字面量；色板预设与预览底色只定义在 `desktop/src/styles/tokens.css`（`--sub-swatch-*`/`--sub-preview-*`），代码层复用 `desktop/src/theme/accent.ts` 动态解析。
   - **零原生 `<select>`（D5）**：全部下拉选择统一用 `SelectField` / Radix `Select`。
   - **`wb-media://` 首帧门禁**：展示 `style.render` PNG 前必须确认 `app.info` 已返回（`mediaReady`），防止首帧 403。
   - **导出路径安全与「打开样式目录」修坑**：`style.export`、`glossary.export_csv`、`app.diagnostics` 传 `path: ""` 落默认 `<media_root>` 路径后再 `fs.reveal`；打开样式目录传 `media_root/styles` 或 `style.file`（严禁照抄旧版 `fs.reveal({ path: "" })`）。
   - **安全补丁与字段对齐**：`app.settings.put` 一律发最小局部嵌套补丁，绝不覆丢 `providers[].api_key`；下载画质只用后端规范大写 `4K/1080P+/1080P/720P/480P`；`compute_type` 补齐 `float32`；不暴露后端未消费的 `llm.thinking`；全仓零 `--cookies-from-browser` 字面量。
   - **静态正则锚点保活**：`SettingsPage.tsx` 原地保留旧版导入卡片与 YouTube 下载保存源码锚点（零裸中文），新增模块拆分至 `desktop/src/pages/settings/` 子文件；既有 7 个 `settings-tab-*` 与全部 `settings-*` testid 原样保留。
   - **隔离测试铁律**：E2E 隔离 `workbench.json` 必须显式重定位 `storage.media_root` 与 `storage.models_root` 至临时目录，禁止污染真实 `%APPDATA%\VideoWorkbench\media\`。
3. **批次 4 RPC 消费清零锁名单（35 条，验收必须全部在 `desktop/src/**` 调用点 > 0 且覆盖真实业务闭环断言）**：
   - #10 字幕样式（11 条）：`style.list`, `style.get`, `style.save`, `style.delete`, `style.import`, `style.export`, `style.fonts`, `style.render`, `style.effective.get`, `style.effective.put`, `style.effective.reset`
   - #11 术语表与缓存（8 条）：`glossary.get`, `glossary.put`, `glossary.import_csv`, `glossary.export_csv`, `subtitle.cache.stats`, `subtitle.cache.clear`, `summary.notes.stats`, `summary.notes.clear`
   - #11 ASR 与 LLM（10 条）：`transcribe.hardware`, `transcribe.cuda.install`, `transcribe.models`, `transcribe.model.download`, `transcribe.model.remove`, `llm.models`, `llm.test`, `llm.local.probe`, `summary.roles`, `summary.prompt.list`
   - #11 下载、设置、诊断与日志（6 条）：`download.backends`, `app.settings.get`, `app.settings.put`, `app.diagnostics`, `app.log_tail`, `fs.reveal`（配合 `app.info` 与 `fs.pick`）

---

## 批次 5 施工冻结：纯类型 IPC 契约增量与方案 1A + 2A（同步记入 `decisions-desktop-pro-redesign.md` D22）

> 日期：2026-12-10。适用范围：批次 5（#12 总结台 4 项 Bug 清零 + 5 小节结构化渲染 + 版本差异说明/已停用角色标注 + 合集总览 `role/model/extra`/版本历史/结构化渲染 + 切页任务重接与进度 + `fs.reveal`；#13 发布台 6 项 Bug 清零 + 4 核心接口 `resolve_video/regenerate/delete/withdraw` + 复制纯文本 + 安全提取 Delta 文本 + 记录行动作与 `publish.updated` 同步）。
> **方案 1A + 2A（已拍板）**：零 Python 后端改动、零新增 RPC 方法、零修改 `desktop/electron/**`、零修改 `desktop/index.html`；`SummaryRefineParams` / `CollectionOverviewParams` 漏声明 `model: str = ""` 与 `service.py:2820` 一并延至批次 6 重打 sidecar 前统一收口；`PublishPage.tsx` 移除顶部 4 个假元数据字段并替换为真实草稿状态概览条；`summary.outline` 占位面板留归批次 6 #20。

1. **`WbRpcMethodMap` 纯类型增补（2 条既有后端 RPC + 1 个可选参数）**：
   - `publish.withdraw`: `params: { id: string }`, `result: JsonObject`
   - `app.open_url`: `params: { url: string }`, `result: { url: string }`
   - `summary.start`: 补 `extra_prompt?: boolean | null`
2. **关键契约、守卫与防踩坑锁定**：
   - **任务事件与切页重接**：`job.finished` 必须按 `job.id` / `project_id`（视频）或 `payload.collection`（合集）精准过滤，并显式处理 `status === "failed"` / `"canceled"` 的 `error_message`（禁止静默吞错）；挂载与切换对象时调 `job.list` 重接运行中 `summary.run` / `summary.collection` 任务，订阅 `job.updated` 显示阶段进度；任务运行中禁用生成与打磨按钮防重入。
   - **模型下拉「跟随设置」**：Radix `Select` 禁止空串 `value`，使用哨兵值（如 `"__follow__"`）映射 `model: ""` 发送给后端；角色下拉带 `passes >= 3`（三轮）提示，版本列表区分已停用角色（`summary.roles.retired`）与未知角色。
   - **合集总览对象数组安全格式化**：`overview.content.watch_order` 为 `{ title, reason, url?, bvid? }[]`、`overlap` 为 `{ kind, text }[]`，必须兼容对象与字符串，严禁渲染出 `[object Object]`。
   - **发布台防脏发布与防 Delta JSON 泄漏**：统一 `extractPlainText(note)` 优先取 `content_text`，否则安全解析 Delta JSON ops（绝不把原始 `[{"insert":...}]` 吐进编辑框）；首次加载已有 `preview.note` 时保留已保存草稿不覆写；切换草稿或重新生成后重置 `confirmed` 并刷新该草稿自身 `publish.get` 返回的 `gates` / `video`；存在未保存脏改动时拦截发布；发布 / 删除 / 撤回均走 Radix `Dialog` 二次确认与防连点锁；标题按 `Array.from(title).length` 计码点且取消静默 `maxLength` 截断，正文显示去空白字数与 20,000 字符上限。
   - **既有静态与 E2E 守卫锚点保活**：`SummaryPage.tsx` 零 `<textarea`、保留单 `<DropZone stage="summary">` 与 `LightSummary` 拖放函数原位、保留 `CollectionSummary` 的 `String(event.name) !== "job.finished"` 锚点；`SummaryMarkdown.tsx` 保留 `data-testid="summary-content"` 且零 `dangerouslySetInnerHTML`/第三方库；`PublishPage.tsx` 保留既有 `publish-*`（含 `publish-bind` 直接绑定）锚点；新增拆分模块落 `desktop/src/pages/summary/` 与 `desktop/src/pages/publish/`；全仓零 `[...A-Za-z...]` 正则（过 `scan_preburial.py`）、零硬编码色（过 `check_colors.py`）、零原生 `<select>`、全量双语零裸中文。
3. **批次 5 RPC 消费清零锁名单（26 条，验收必须全部在 `desktop/src/**` 调用点 > 0 且覆盖真实业务闭环断言）**：
   - #12 总结与合集（12 条）：`summary.models`, `summary.roles`, `summary.start`, `summary.get`, `summary.refine`, `summary.restore`, `summary.export`, `summary.light.probe`, `summary.light.prepare`, `collection.list`, `summary.collection.overview`, `summary.collection.get`
   - #13 发布全量（10 条）：`publish.resolve_video`, `publish.preview`, `publish.note`, `publish.list`, `publish.get`, `publish.delete`, `publish.publish`, `publish.withdraw`, `publish.records`, `publish.regenerate`
   - 联动与外链（4 条）：`job.list`, `job.get`, `fs.reveal`, `app.open_url`

---

## 批次 6 施工冻结：纯类型 IPC 契约增量、后端 3 处收口与打包验收方案（1A + 2A + 3A，同步记入 `decisions-desktop-pro-redesign.md` D23）

> 日期：2026-12-13。适用范围：批次 6（#15 切片台批量导出/分组历史/NLE 轮询与打开目录/候选状态与逐帧微调；#16 竖屏主体追踪/BGM 与闪避/封面/文案四件套；#20 接实 `capture.sources` / `capture.queue` / `summary.outline` 三个 `placeholder` 面板；1A 后端 3 处确定 Bug 收口与官方重编侧车；3A 本地全量打包与验包）。
> **方案 1A + 2A + 3A（已拍板）**：仅修 `video_workbench/app/service.py` 3 处明确 Bug（零新增 RPC 方法，`rpc_baseline.txt` 保持 150 条），零修改 `bili_scribe/**`、`desktop/electron/**`、`desktop/index.html`、`desktop/e2e/m6/scan_preburial.py`；`NleDeliveryPanel` 保持 `place_in_app: false` 并补作业轮询/路径/`fs.reveal`；本地完成 `build_desktop_release.py` 与 `accept_desktop_package.py --no-build` 验收，不 push、不发 Release。

1. **`WbRpcMethodMap` 纯类型增补（9 条既有后端 #16 `clip.*` RPC）**：
   - `clip.focus`: `params: { project_id?: string }`，`result: JsonObject`
   - `clip.focus.save`: `params: { project_id?: string; focus?: Array<{ t_ms: number; x: number; manual?: boolean }>; clear?: boolean }`，`result: JsonObject`
   - `clip.focus.analyze`: `params: { project_id?: string; enhance?: boolean | null; subject?: string }`，`result: { job: WbJobSnapshot }`
   - `clip.focus.subject`: `params: { project_id?: string; subject?: string }`，`result: JsonObject`
   - `clip.copy`: `params: { candidate_id: string; regenerate?: boolean }`，`result: JsonObject`
   - `clip.copy.save`: `params: { candidate_id: string; title?: string; description?: string; tags?: string[] }`，`result: JsonObject`
   - `clip.cover`: `params: { candidate_id: string; at_ms?: number }`，`result: JsonObject`
   - `clip.cover.frames`: `params: { candidate_id: string; count?: number }`，`result: JsonObject`
   - `clip.cover.upload`: `params: { candidate_id: string; path: string }`，`result: JsonObject`
2. **关键契约、守卫与防踩坑锁定**：
   - **切片页静态守卫保活**：`ClipPage.tsx` 严格保留 `deliverCandidateIds` 声明、`toggleChecked` 不含 `setSelectedId`、双 `stage="clip"` 与 `onClipDrop` 切片结构、`VideoPlayer` / `wb-clip-top` / `wb-clip-timeline` / `clip-candidates` 锚点；新增模块拆分至 `desktop/src/pages/clip/` 子目录，严禁把 `ClipPage.tsx` 写成巨石。
   - **NLE 守卫保活（2A）**：`NleDeliveryPanel.tsx` 严守 `s1-nle-unit-checks.mjs` 与 `scan_preburial.py` P5（保持 5 渠道顺序、`place_in_app: false`、`channel: selected`、多选 `if (isMulti)` 分支与全部导出符号），补齐 `job.get`/`job.finished` 轮询、`result.path`、`result.notes` 与 `fs.reveal`。
   - **文件选取与 `wb-media://` 首帧门禁**：BGM 选歌走 `fs.pick({ kind: "audio" })`，封面上传走 `fs.pick({ kind: "file" })`（严禁传 `kind: "image"`）；渲染 `clip.cover` / `clip.cover.frames` 缩略图前完成 `app.info`（`mediaReady` 门禁）确保 `media_root`/`cache_root` 已白名单放行。
   - **#20 面板接实与旧布局兼容**：移除 `STAGES` 中 3 个 `kind: "placeholder"`，但保留 `workspace.panel.empty.*` 字典兜底；`WorkspaceDock.tsx` 按 `params.kind` 与 `props.api.id` 双重分发并保留 `data-dock-panel={props.api.id}`，确保老用户持久化布局无缝升级。
   - **全仓红线**：零 `[...A-Za-z...]` 正则、零硬编码颜色、零原生 `<select>`、零 `window.confirm`/`window.prompt`（候选删除用 Radix `Dialog`）、全量双语零裸中文、所有 `pages/**/*.tsx` 的 `className` 均在 `styles/**/*.css` 有定义。
3. **批次 6 RPC 消费清零锁名单（25 条，验收必须全部在 `desktop/src/**` 调用点 > 0 且覆盖真实业务闭环断言）**：
   - #15 切片基础与 NLE（10 条）：`clip.analyze`, `clip.candidates`, `clip.create`, `clip.update`, `clip.delete`, `clip.export`, `clip.export.batch`, `clip.exports`, `clip.deliver`, `nle.info`
   - #16 成片四件套（9 条）：`clip.focus`, `clip.focus.save`, `clip.focus.analyze`, `clip.focus.subject`, `clip.copy`, `clip.copy.save`, `clip.cover`, `clip.cover.frames`, `clip.cover.upload`
   - 联动与 #20（6 条）：`style.list`, `fs.pick`, `fs.reveal`, `job.get`, `job.list`, `job.retry`（配合 `app.info`、`summary.get`、`download.resolve`、`download.start`、`task_mode.*`）

---

## 修订（2026-12-19）：解除批次 2 转录缓存只读限制，落地 A++ 强制重转录与缓存一致性

- **背景**：批次 2 曾拍板零 Python 后端改动，导致字幕台「重新转录」在同参数下必中 `transcript.wb.json` 缓存；同时 `_store_subtitles` 覆写 `transcript.json` 不清缓存、v1.4.1 自动规则断句参数未进 `cache_key`，导致老缓存和人工改写后的字幕被误当 ASR 缓存复用。
- **已拍板（A++）**：
  1. `transcribe.start`（`TranscribeStartParams`、`transcribe_start`、`transcriber.py`、`ipc-contract.ts`、`subtitle-logic.ts`）新增 `force: bool = False`，默认仍命中缓存，显式 `force=True` 时忽略缓存强制重跑 ASR。
  2. `TranscribeDialog` 新增「忽略缓存，强制重新转录」勾选框（`data-testid="transcribe-force"`），字幕台已有字幕点击「重新转录」时 `defaultForce={hasSegments}` 默认勾选，素材库默认不勾选。
  3. `_store_subtitles` 改写 `transcript.json` 后调用 `invalidate_cache(root)` 删除旧 `transcript.wb.json`，杜绝人工编辑/智能断句/优化/外源字幕被当成 ASR 原始缓存复用。
  4. `transcriber.cache_key` 纳入 `split_max_cjk` / `split_max_en`（缺省 `None` 时不写入以保持直接调用兼容；`make_transcribe_handler` 始终传入生效值），使未带规则断句指纹的老缓存及改过断句上限的缓存自动失效重跑。
