# Sublate v1.7.x 缺陷修复与体验闭环（v4）· 决策记录

> 状态：**已全部确认封板（D0–D7）**
> 对齐强度：3 档（细问：检查目标、约束、取舍和默认假设）
> 记录方式：结论 + 理由
> 日期：2026-12-24
> 基线分支：`main`（`9188284` `chore(release): bump version to 1.7.0 and update CHANGELOG`）
> 关联既有决策：[decisions-clip-review-and-motion.md](./decisions-clip-review-and-motion.md)、[decisions-oss-roadmap-phase0.md](./decisions-oss-roadmap-phase0.md)、[decisions-oss-roadmap-phase2.md](./decisions-oss-roadmap-phase2.md)、[DESIGN.md](../DESIGN.md)、[AGENTS.md](../AGENTS.md)

---

## 一、已确认决策（D0–D7）

| 编号 | 对应项 | 议题 | 结论 | 理由 |
|---|---|---|---|---|
| **D0** | 施工模式与模型路由 | 执行架构、分批节奏与 DSH 模型 | **模式 ①：AGY 主控架构/前置探针/独立审查与实测打回 + DSH 单会话（同一 `reuseKey`）串行分 4 批施工**。<br>DSH 首选模型：`provider: "magpie"`, `model: "workbuddy-ai/kimi-k3.2-flash"`, `reasoningEffort: "high"`（注：开工前通过 DSH 探测核实模型 ID 是 `workbuddy-ai/kimi-k3.2-flash` 还是 `workbuddy/kimi-k3.2-flash`）；额度耗尽时依次切换另外两个通道（`trae-cn/kimi-k3.2-flash-max` → `trae-cn/deepseek-v4.1-flash-1214-max` / `workbuddy/deepseek-v4.1-flash`）。每批验收合格后停下等用户确认再 `git commit`。 | 4 个批次每批涉及 6–15 个跨栈文件且共享 `service.py` / `rpc.py` / i18n / `SettingsPage.tsx` 热点文件，且 `AGENTS.md` 禁止并发 `pytest` 与同仓并发写；串行单会话 + AGY 异构审查兼顾省额度、防冲突与质量把关。 |
| **D1** | `#1` 配置模式下拉框 UI | `ModeConfigDialog` 右栏检查器长选项（如 `跟随人工挑片（仅已选）`）折行居中挤压 | 修复 [Select.tsx](../desktop/src/components/ui/Select.tsx) / [controls.css](../desktop/src/styles/controls.css) / [business-pages.css](../desktop/src/styles/business-pages.css) 中长选项在触发器内的渲染：强制**单行左对齐 + 省略号截断**，检查器右栏下拉宽度从 `176px` 适度放宽至 `208px`（令 `跟随人工挑片（仅已选）` 完整显示），并为 [param-field.tsx](../desktop/src/pages/capture/param-field.tsx) 补齐 `title` 悬浮完整文案。 | 彻底消除 2 行贴边挤压与对齐错乱，同时保留整列右对齐秩序与超长文案的可读性兜底。 |
| **D2** | `#2` + `#3` 通知去噪与待挑片强提醒 | 流水线子步骤乱弹「任务完成」+ `clip.review` 暂停态缺强提醒 | ① **子步骤全静默归口至父流水线**：主进程（[job-activity.ts](../desktop/electron/job-activity.ts)、[shell-ipc.ts](../desktop/electron/shell-ipc.ts)）过滤带 `pipeline_id` 的子任务，仅在**父流水线终态**（全部完成 / 整条失败 / 进入 `waiting_review`）及**独立非流水线任务**时触发系统通知、提示音与任务栏闪烁；<br>② **待人工挑片强提醒**：流水线进入 `waiting_review` 时，应用内右下角弹出**常驻卡片**（不自动消失，含「去切片台挑选」主操作 + 手动关闭；进入挑片/恢复或取消流水线后自动消退），应用失焦在后台时**同步发 Windows 系统通知**（点击聚焦并直达切片台）+ 闪任务栏；<br>③ **独立 `action` 提示音**：[sound.ts](../desktop/src/system/sound.ts) 在 3 套音色（`chime` / `marimba` / `tap`）下均新增区别于 `success`（上行）与 `error`（下行）的第 3 种 `action` 音型，遵守既有三档提醒设置（全部 / 仅后台 / 静音），并在「设置 → 通知」补充 `action` 试听按钮。 | 根治多步流水线刷出 20+ 条「任务完成」误导弹窗的问题，同时把需要人工介入的暂停态做成与完成/失败视觉与听觉双区分的强提醒。 |
| **D3** | `#4` 视觉精析模型路由 | `llm.tasks.vision` 留空时为何不能用通用默认模型 + 命名/报错割裂 | **选 B（真「跟随默认」+ 精准归因）**：<br>① 用户**显式**执行视觉精析（流水线 `clip.refine` 步骤或切片台手动精析）且 `llm.tasks.vision == ""` 时，**直接回落使用当前生效的默认通用模型**；若默认模型原生支持多模态（Gemini / GPT-4o / Claude / Qwen-VL / GLM-V 等），零配置直接跑通；<br>② 若默认模型是纯文本、上游拒收图片（如 `400` / `image_url` / `vision` / `multimodal` 不支持），后端精准归因并报错指路：「当前默认模型（xxx）不支持图像输入，请在「设置 → 模型 → 按任务指定模型 → 图像理解（视觉精析）」中指定多模态模型」；<br>③ `clip_analyze` 中的隐式附带精析（`flag=None`）保持仅在显式配置 `tasks.vision` 时触发，避免纯文本用户每次分析白撞一次 400；<br>④ 统一三处文案口径（报错 / 设置页「图像理解（视觉精析）」/ 模式配置器），并清晰说明留空即跟随默认模型（需默认模型支持看图）。 | 兼顾多模态通用大模型用户的零配置开箱体验与纯文本模型用户的精准排错引导，消除「UI 写跟随默认却永远报未配置」的割裂。 |
| **D4** | `#5` + `#7` B 站账号登录（设置页 + 首启向导） | 设置页缺失 B 站登录入口 + 首启向导补账号步骤（YouTube 暂不做） | ① **复用 `BiliClient` 零改 `bili_scribe/**`**：在 `video_workbench` 补齐 B 站账号 RPC（状态查询、生成二维码、轮询扫码、手动 Cookie 登录、退出登录），凭据写入 Sublate 独立的 `~/.video-workbench/wb.db` + `key.bin`；<br>② **满足 `connect-src 'none'` CSP**：二维码图像绝不走外链，优先由后端生成 `data:image/png;base64,...` 或前端纯本地 SVG 渲染 `qr_generate()` 返回的 URL（Batch 2 动手前核验 Python/前端依赖选最稳零外链方案）；<br>③ **统一组件两处复用**：实现 `BiliAccountCard`（`mode?: "onboard" | "settings"`），主推扫码登录 + 折叠式手动 Cookie（`SESSDATA` / `bili_jct` / `DedeUserID`）兜底 + 登录态/昵称展示与退出登录；挂入「设置 → 下载与网络」顶部及 [OnboardPage.tsx](../desktop/src/pages/OnboardPage.tsx) 作为可选可跳过步骤；<br>④ **YouTube 登录本次不做**（保持现有 `cookies.txt` 选择器不变）。 | 补齐 Phase 0 去 `bili-scribe` 耦合后遗留的新装用户无法登录 B 站的断口，且与后续 D5/D6 形成完整闭环。 |
| **D5** | `#8` + `#9` 画质降级阻断与复用校验 | 下载静默降级无告警阻断 + `_existing_is_same()` 复用 480P 脏原片 | ① **区分原因处理降级**：下载前/下载后结合账号登录态与片源可选画质判定——若是**可避免降级**（例如未登录 / Cookie 失效导致落盘画质低于请求画质且非片源原生封顶），默认**阻断任务报错并引导登录**，且**不把降级糊片留作可复用合法缓存**；若是**片源原生封顶**（如老视频最高仅 720P），**记录告警并放行**，侧车写入 `source_capped: true`（及片源可用最高画质元数据）防止重跑死循环；同时在「设置 → 下载与网络」提供画质不足策略开关（默认「可避免降级时阻断」，可选「仅告警继续」）；<br>② **修复 `_existing_is_same()` 盲区**：[download_worker.py](../video_workbench/workers/download_worker.py) 复用校验必须比对侧车 `quality_actual` 与本次 `quality_requested`（仅当画质达标或显式 `source_capped: true` 才允许复用；旧侧车缺画质字段且实测分辨率不达标亦不盲目复用）；<br>③ **高画质重下覆盖联动**：当旧低清片被重新下载的高清片覆盖后，**自动清理旧编辑代理（proxy）并刷新数据库中的 `media_path` 与分辨率/宽高元数据**，同时**完整保留已有字幕、笔记与切片候选**。 | 杜绝「没登录悄悄下成 480P 跑完整套转录切片、重新登录后仍默默复用脏原片」的双重事故，同时不误杀原生低清老片，也不误删用户既有创作成果。 |
| **D6** | `#10` B 站下载复用平台字幕 | B 站下载的视频未能像 YouTube 一样复用平台人工/AI 字幕 | 复用 [bili_subs.py](../video_workbench/core/bili_subs.py) 的 B 站字幕拉取能力接入 [download_worker.py](../video_workbench/workers/download_worker.py)：<br>① **强制原始逐句时间戳**：走 `_parse_subtitle()` 原始逐句切分（**严禁**套用轻量总结的 15 秒 / 90 字聚合），保留完整 `origin`（`bili_human` / `bili_ai`）与语言信息写入项目 `transcript`；<br>② **默认策略与开关**：默认「**优先复用 B 站人工字幕，无人工则复用 B 站 AI 字幕**」，并在设置页/采集侧提供清晰开关（允许关闭 AI 字幕或关闭平台字幕复用）；<br>③ **静默回落**：未登录、接口失败或视频无字幕时仅记日志不判下载失败，后续流水线自动回落本机 Whisper/ASR 转录；成功复用则后续转录步骤跳过。 | 大幅节省有字幕 B 站视频的本机转录耗时，同时保住切片精剪/去水/字幕烧录所需的逐句时间轴精度。 |
| **D7** | `#6` BBDown 软件内一键下载安装 | 用户需手动找 `BBDown.exe` 放 `tools/` 对安装版不友好 | 在「设置 → 下载与网络」新增 **BBDown 一键下载 / 更新**能力：<br>① **落盘至用户可写目录**：下载解压到 `~/.video-workbench/tools/bbdown/`（绝不写程序安装目录），并将该目录纳入 [downloader.py](../video_workbench/core/downloader.py) `find_bbdown()` 默认查找链（优先级仅次于用户显式配置的 `bbdown_path`）；<br>② **官方源 + 代理复用**：从 `nilaoda/BBDown`（MIT）GitHub Releases 按当前平台/架构匹配发行包，拉取自动走设置页配置的代理，失败给出清晰网络/代理提示并保留手动选择本地可执行文件入口；<br>③ **修正过时文案**：清理采集页/设置页里要求把 `BBDown.exe` 手动放进 `tools/` 目录的过时提示。 | 解决打包安装版 `Program Files` 不可写与手工找工具门槛高的问题，且不将第三方下载器打进主安装包（保持主包合规与可独立升级）。 |

---

## 二、四批次施工计划（严格串行、每批确认后存档）

1. **Batch 1（UI + 视觉精析 + 通知/待挑片提醒）**：`#1` + `#4` + `#2` + `#3`
2. **Batch 2（B 站账号登录闭环）**：`#7` + `#5`（开工前 AGY 先核 `rpc_baseline` 锁文件与二维码生成方案）
3. **Batch 3（画质降级防线 + 复用校验 + B 站字幕复用）**：`#8` + `#9` + `#10`（开工前 AGY 先跑 B 站未登录/已登录画质探测最小实测探针，钉死判定契约）
4. **Batch 4（BBDown 一键下载安装）**：`#6`

---

## 三、硬边界（全 4 批不可逾越）

1. **不可变资产零改动**：严禁修改 `bili_scribe/**`、6 份字节锁定提示词 `video_workbench/resources/prompts/*.txt` 以及 vendored 锁定文件（`core/summary/{roles,summarizer}.py`、`infra/notecache.py`）。
2. **安全与架构红线**：零 TCP 端口监听；渲染端保持 `connect-src 'none'` CSP；不引入 GPL/AGPL 二进制随包分发；严禁写入或清理 `C:\Users\b1596\.dsh\`。
3. **契约与基线同步**：Batch 2/4 新增 RPC 时必须同步核查并更新 `rpc_baseline` 及相关合同测试；所有新增 UI 文案必须同步补齐 `zh-CN` 与 `en-US` 双语且零硬编码色值（纯 `tokens.css` 变量、三皮肤 `studio / ark / exhibition` 覆盖）。
4. **测试与提交纪律**：单机同一时刻仅允许 1 个 `pytest` 进程；UI 截图落 `tmp_path` 不污染 `docs/screenshots/**`；每批 DSH 交付必须由 AGY 独立审 diff + 实测端到端业务闭环（前端视觉由 AGY 亲自看截图复核，因 DSH 看图工具先前存在故障），验收后停下等用户确认再按显式 pathspec 执行本地 `git commit`（不误收工作区既有的未跟踪 `evidence/` 与日志，且未要求不 `git push`）。
