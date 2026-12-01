# Phase 1：核心护城河加固（NLE 交接排雷与扩面 + 知识出口闭环 + YouTube 一等公民）

- 所属阶段：Phase 1 / 5（阻塞 `v1.0.0` 首发）
- 上游总览：[00-overview.md](00-overview.md)
- 前置依赖：Electron 新壳（`M0–M6`）与 Phase 0 技术地基（[decisions-oss-roadmap-phase0.md](../decisions-oss-roadmap-phase0.md)）全部验收完成
- **决策定案**：[decisions-oss-roadmap-phase1.md](../decisions-oss-roadmap-phase1.md)（`2026-12-01` 已通过 `grill` 两轮对齐，Q1–Q8 全部拍板）

---

## 1. 阶段定位与背景

为什么在 Electron 新壳做完后第一件事做 Phase 1，而不是直接打包或发版？

根据 [竞品深度调研](../research/2026-12-01-videoworkbench-competitors.md) 的一线结论，VideoWorkbench 对外竞争真正能打穿市场的只有两个差异化组合拳：
1. **AI 粗剪 → 专业 NLE 无损交接**（对标海外付费工具 `Eddie AI` / `Gling.ai`，避开与 `AutoClip` 卷花字模板）；
2. **长视频深度知识提炼**（对标 `BiliNote` / `BibiGPT`，把一次本地 ASR 的副产品变成可长期沉淀的图文笔记）。

但本仓当前在这三处各有短板：**`video_workbench/core/nle.py` 依赖剪映 5.9.0 明文草稿骨架且缺 Premiere/FCP 通道**（大陆版剪映 6.0+ 已加密草稿，直接分发会引爆差评），**缺少把 `frames.py` 关键帧与 `summarizer.py` 总结结合输出的图文笔记导出**，且 **`resolver.py` / `download_worker.py` / `db.py` 强耦合 B 站 `bvid` 尚无法接收 YouTube 链接**。Phase 1 先把核心价值与非 B 站底座做扎实，再谈安装器和推广。

---

## 2. 前置条件与进入门槛

- Electron 新壳（`M0–M6`）7 阶段主链路与 Phase 0 技术地基已全部验收通过。
- 工作区无未确认/未存档的残留改动（`git status` 干净）。

---

## 3. 本阶段核心交付范围（已按 Q1–Q8 拍板定稿）

### 3.1 大陆剪映 6.x+ 真机实测与版本边界定案（Q1 = A）
- **涉及模块**：`video_workbench/core/nle.py`（`detect_apps` 区分 `JianyingPro` / `CapCut`、`CHANNELS`、导出提示文案）、`video_workbench/resources/export_templates/jianying/`、前端切片交付面板。
- **定案动作**：
  - 不碰加密逆向，保留 `jianying` 通道但显式收窄为「**剪映 5.9.x / CapCut 国际版**」，复用 Phase 0 预埋的 `version_limited` 告警槽位；
  - 在本机实装的 **剪映专业版 `11.5.3.14501`** 上实测现 5.9.0 明文草稿导入与打开表现，落盘实测结论报告并同步至 UI 与 `README`。

### 3.2 扩展专业 NLE 5 通道、多选粗剪时间轴与伴生字幕（Q2 + Q6 = 顺位 1）
- **涉及模块**：`video_workbench/core/nle.py`、`video_workbench/app/service.py`（`nle_info`、`clip_deliver`）、`desktop/shared/ipc-contract.ts`、对应 `tests/wb/` 单测。
- **定案动作**：
  - 正式扩展为 5 通道，展示顺位 **`fcpxml → otio → premiere_xml → bundle → jianying`**，`default_channel` 切为 **`"fcpxml"`**（`fcpxml` / `otio` / `premiere_xml` 并列 `recommended` 且均支持 `multi_clip: true`）；
  - `fcpxml`（1.9/1.10）与 `premiere_xml`（XMEML v4/v5）必须**音视频联轨**、指向本地源文件 `file://` URL（不拷贝母版）、支持 NTSC 有理数帧率（`24000/1001`、`30000/1001`、`60000/1001`）；
  - `clip_deliver` additive 新增 `candidate_ids` 与 `order_mode`（`"timeline"` / `"selection"`）支持多段首尾无缝粗剪拼接，并在工程文件旁自动输出**0 点对齐的伴生 `.srt`**。

### 3.3 知识出口闭环：带关键帧截图的 Markdown / Obsidian 笔记包（Q4 = A, Q8）
- **涉及模块**：`video_workbench/core/frames.py`、`video_workbench/core/summarizer.py`、`video_workbench/app/service.py`（新增 `summary.export` RPC）、总结台导出按钮。
- **定案动作**：
  - 支持将单视频总结导出为「自包含文件夹（`<标题>.md` + `assets/`）」或「`.zip`」（POSIX `/` 路径），并顺手支持**合集综述**纯文本 Markdown 导出；
  - 导出时按 `summary.timeline` 时间戳从本地源视频按需精准抽取 **`1280px`（JPEG `q=85`）** 截图（默认上限 `max_frames = 16`，超限按「保留首尾 + 中间均匀抽稀」；无源视频的轻量总结自动平滑降级为纯文本或已有缓存）；
  - 含完整 YAML Frontmatter、B 站/YouTube 时间码跳转反链（`?t={sec}`）与相对路径截图引用，兼容 Obsidian / Notion / Typora。

### 3.4 YouTube 一等公民全链路建设（Q3 = A, Q5 = A, Q7）
- **涉及模块**：`video_workbench/infra/db.py`（`SCHEMA_VERSION = 8`）、`infra/repo.py`、`core/layout.py`、`core/resolver.py`、`core/downloader.py`、`workers/download_worker.py`、`core/summary_source.py`、`config.py`。
- **定案动作**：
  - **`wb_project` 升 `SCHEMA_VERSION = 8`**：新增 `platform`、`external_id`、`source_url` 与索引（绝不污染 `bvid`），侧车与下载 worker 按 `(platform, external_id)` 去重；
  - **解析与字幕策略**：通过 `yt-dlp --dump-single-json` 支持 YouTube 单视频 + Playlist + Chapters；官方人工字幕默认直接复用跳过 Whisper（多语种按 **原声语言 → 中文 → 英文** 选轨，预览可手选），仅自动字幕时默认本地 Whisper（允许手选跳过）；支持 **YouTube 仅字幕轻量总结**；
  - **代理与反风控**：`DownloadConfig` 新增 `proxy`（空串继承 `HTTP_PROXY`/`HTTPS_PROXY`）与 `youtube_cookies_file`（Netscape `cookies.txt`，不做 `--cookies-from-browser`），补齐 `bot_check` / `age_restricted` / `private` 错误分类与 `msg_code`。

---

## 4. 与既有决策的冲突点（已显式拍板）

1. **`README-VideoWorkbench.md` 原边界扩展**：原边界写“剪映草稿只保证能打开、时间轴对”；现正式收窄为「仅面向剪映 5.9.x / CapCut 国际版」，主推 `fcpxml` / `otio` / `premiere_xml`。
2. **NLE 导出范围与默认通道扩展**：Phase 0 过渡默认通道 `"otio"` 在 Phase 1 正式切换为 `"fcpxml"`，扩展至 5 通道、支持多选粗剪与伴生 `.srt`，并保持 `service.py:clip_deliver` 默认参数向后兼容。
3. **数据库与非 B 站模型升级**：`wb_project` 从 `SCHEMA_VERSION = 7` 升至 `8`，正式脱离「全链路假定存在 `bvid`」的过渡假设。

---

## 5. `grill` 决策问题清单（已全部拍板）

> 以下 5 项及细化的 Q1–Q8 已于 `2026-12-01` 完成两轮 `grill` 对齐并全部拍板，完整技术契约见 [decisions-oss-roadmap-phase1.md](../decisions-oss-roadmap-phase1.md)。

1. **剪映通道去留（Q1 = A）**：不碰加密逆向，收窄提示为 `5.9.x / CapCut 国际版` 并区分目录提示，主推专业 NLE。
2. **NLE 新增通道与字幕策略（Q2 + Q6 = 顺位 1）**：`fcpxml` + `premiere_xml` 双上，顺位 `fcpxml → otio → premiere_xml → bundle → jianying`（默认 `fcpxml`）；同步支持多选粗剪时间轴与伴生 0 点对齐 `.srt`。
3. **Obsidian / Markdown 截图策略（Q4 = A, Q8）**：按 `summary.timeline` 精准抽帧（`1280px` JPEG `q=85`），默认上限 16 张（留首尾+中间均匀抽稀），支持目录 + `.zip` 双模式与合集综述纯文本导出。
4. **YouTube 接入、字幕与反风控（Q3 = A, Q5 = A, Q7）**：`SCHEMA_VERSION = 8` 独立建模 + 单视频/Playlist + 人工字幕优先复用（原声优先，可手选）/ 自动字幕默认 Whisper（可手选跳过）+ 仅字幕轻量总结 + `proxy` / `youtube_cookies_file`（不做 `--cookies-from-browser`）。
5. **非目标隔离**：确认本阶段绝对不碰花字动效模板与自动下载 BGM 曲库。

---

## 6. 边界与验收标准

### Out of Scope（本阶段不做）
- 不改 `electron-builder` 打包与 FFmpeg 夹带逻辑（留到 Phase 2）。
- 不做 MCP Server 与全站英文翻译（留到 Phase 3）。
- 不做 `--cookies-from-browser` 自动读浏览器 Cookie。
- 不动 `bili_scribe/**` 与 6 份字节锁定提示词 `video_workbench/resources/prompts/*.txt`。

### Definition of Done（验收标准，Q6 = 验收 A）
- [ ] 在本机 **剪映专业版 `11.5.3.14501`** 完成实测并产出《剪映 6.x+/CapCut 草稿兼容性实测结论》，UI 与文档提示闭环。
- [ ] 同一多选切片工程导出 `fcpxml`、`otio`、`premiere_xml` + 伴生 `.srt`：在本机 **Adobe Premiere Pro 2026** 实机导入 `premiere_xml` + `.srt`（含多段拼接与 `29.97` NTSC 帧率）验证音画同步与字幕对齐；`fcpxml` 与 `otio` 通过严格自动化 XML/Schema 与帧率算术回归测试（若另装免费版 DaVinci Resolve 则追加实机核验但不硬阻塞）。
- [ ] 对含章节 30 分钟+ 本地视频导出 Markdown/Obsidian（`folder` 与 `zip`），本地阅读器 100% 正常渲染且 Frontmatter、反链、16 张抽稀正确；轻量总结降级与合集综述纯文本导出可用。
- [ ] 实测 YouTube 长视频（带人工字幕+章节）走通「轻量总结」与「下载+复用人工字幕」，无人工字幕视频走通默认 Whisper + 手选跳过开关，Playlist、代理/Cookie 与 `bot_check`/`age_restricted` 错误码清晰无 raw traceback。
- [ ] 全仓回归与静态门禁通过（`pytest tests/wb -q`、`ruff check .`、`ruff format --check --diff .`、`npm run typecheck`、`check_colors.py`），且锁定文件零改动。

---

## 7. 新对话开场提示词（直接复制使用）

```text
我已完成 VideoWorkbench 的 Electron 新壳打磨，现在准备启动开源增长路线图的 Phase 1（核心护城河加固：NLE 交接排雷与扩面 + 知识出口闭环 + YouTube 同等待遇）。

请你先只读阅读以下资料建立上下文（先不要修改任何代码）：
1. docs/roadmap/00-overview.md
2. docs/roadmap/phase-01-nle-and-knowledge-moat.md
3. docs/research/2026-12-01-videoworkbench-competitors.md
4. AGENTS.md 与 video_workbench/core/nle.py、frames.py、summarizer.py

读完后严格按照 `grill` 技能（C:\Users\b1596\.gemini\config\plugins\dsh-utility-skills\skills\grill\SKILL.md）与我分轮对齐 phase-01 中的决策点，等全部拍板后再制定实施计划。
```
