# 决策档案：开源竞争与增长路线图 · 阶段 1（Phase 1 核心护城河加固）

> 日期：2026-12-01  
> 协作模式：`grill` 两轮对齐（Q1–Q8 全部拍板，4 档深挖）  
> 前置依赖：Electron 新壳 `M0–M6` 与阶段 0（[decisions-oss-roadmap-phase0.md](decisions-oss-roadmap-phase0.md)）全部验收完成  
> 关联文档：[roadmap/00-overview.md](roadmap/00-overview.md) · [roadmap/phase-01-nle-and-knowledge-moat.md](roadmap/phase-01-nle-and-knowledge-moat.md) · [decisions-oss-roadmap-phase0.md](decisions-oss-roadmap-phase0.md) · [research/2026-12-01-videoworkbench-competitors.md](research/2026-12-01-videoworkbench-competitors.md) · [README-VideoWorkbench.md](../README-VideoWorkbench.md)

---

## D0｜定位、前置基线与既有口径修订

1. **前置基线修正（`M0–M6 + Phase 0`）**：
   - 统一修正 [phase-01-nle-and-knowledge-moat.md](roadmap/phase-01-nle-and-knowledge-moat.md) 中原误写的 `M0–M7` 表述，明确本阶段前置条件为：**Electron 新壳 `M0–M6` 与 Phase 0 技术地基（单文件 `workbench.json`、独立 `wb.db`/`key.bin`、强类型 i18n、NLE 元数据契约与跨平台护栏）全部验收通过且 `git status` 干净**。
2. **严守全仓不可变红线与 Non-Goals**：
   - 保持 MIT License，严禁拷贝或引入 GPL/AGPL 组件；
   - 严守零 TCP 端口监听、渲染进程 CSP `connect-src 'none'`（仅允许 Named Pipe / `wb-media://`）；
   - 严禁修改 `bili_scribe/**`、6 份字节锁定提示词 `video_workbench/resources/prompts/*.txt` 以及 vendored 锁定文件（`core/summary/{roles,summarizer}.py`、`infra/notecache.py`）；
   - 严守全阶段战略不做清单：本阶段绝对不碰花字动效模板与自动下载 BGM 曲库。
3. **既有口径显式升级（Supersedes）**：
   - **剪映草稿边界收窄**：升级原 `README-VideoWorkbench.md` 中“剪映草稿只保证能打开、时间轴对”的口径，显式收窄为「仅面向剪映 5.9.x / CapCut 国际版」，主推专业 NLE 通道；
   - **NLE 通道扩面与粒度升级**：从 Phase 0 的 3 通道（`otio` 默认）扩展至 **5 通道**（`fcpxml` 为推荐默认），并从单切片交付升级为支持**单/多选粗剪时间轴 + 伴生 0 点对齐 `.srt`**；
   - **YouTube 从「核验」升级为「一等公民全链路建设」**：实查确认当前 `resolver.py`、`download_worker.py`、`db.py`、`summary_source.py` 均强耦合 B 站 `bvid`，故 Phase 1 正式纳入 `SCHEMA_VERSION = 8` 数据库升级、独立解析下载链、字幕策略分流、仅字幕轻量总结与代理/Cookie 反风控配置。

---

## D1｜剪映 6.x+ 真机实测与兼容边界（Q1 = A）

- **不碰加密逆向**：绝不破解或逆向大陆版剪映 6.0+ 加密草稿（规避合规、安全与高维护成本风险）；保留 `jianying` 通道，但定位与文案明确收窄为「**剪映 5.9.x / CapCut 国际版**」。
- **目录与版本区分探测**：增强 `video_workbench/core/nle.py:detect_apps()`，在扫描 `_JIANYING_ROOTS` 时显式区分大陆版 `JianyingPro` 与国际版 `CapCut` 目录（并尽可能读取本地安装版本信息），向 `nle.info` 返回精准 `note_code` / `compat_code`（复用 Phase 0 预埋的 `version_limited` 与 `nle.jianying.v5_limit` 告警槽位）。
- **本机真机实测闭环**：利用本机已探测到的 **剪映专业版 `11.5.3.14501`**（含草稿箱目录）实测现 `nle.py` 基于 5.9.0 剥离模板生成的 `draft_content.json` + `draft_meta_info.json` 能否识别、打开与二次编辑；将实测结果写成《剪映 6.x+/CapCut 草稿兼容性实测结论》并同步至交付页 UI 提示与 `README`。

---

## D2｜专业 NLE 5 通道矩阵、多选粗剪时间轴与伴生字幕契约（Q2 + Q6 = 顺位 1）

### 2.1 5 通道注册表、顺位与默认通道

- **通道清单与展示顺位**：`nle.CHANNELS` 扩展并固定为 **`("fcpxml", "otio", "premiere_xml", "bundle", "jianying")`**。
- **默认通道切换**：`nle.info` 顶层 `default_channel` 由 Phase 0 的过渡默认值 `"otio"` 正式升级为 **`"fcpxml"`**（DaVinci Resolve 与 Final Cut Pro 均免插件原生支持，覆盖面最广且无插件/版本门槛）。
- **`service.py:clip_deliver` 后端守旧兼容**：Python 函数签名默认参数 `channel: str = "jianying"` 与 `candidate_id: str = ""` 继续保留，守住既有 RPC 与历史测试契约；Electron 前端与 CLI 统一读取 `nle.info.default_channel`（`"fcpxml"`）并显式传参。

| `key` | `tier` | `compat_status` | `timeline` | `subtitle_track` | `multi_clip` | `copy_media` | 说明 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `fcpxml` | `"recommended"` | `"verified"` | `true` | `false` | `true` | `false` | FCPXML 1.9/1.10，DaVinci Resolve / FCP 原生免插件 |
| `otio` | `"recommended"` | `"verified"` | `true` | `false` | `true` | `false` | OpenTimelineIO JSON（同步补齐 `multi_clip: true`） |
| `premiere_xml` | `"recommended"` | `"verified"` | `true` | `false` | `true` | `false` | Adobe Premiere Pro XMEML v4/v5（Premiere / Resolve 通吃） |
| `bundle` | `"fallback"` | `"verified"` | `false` | `false` | `false` | `true` | 通用降级包（成片/源视频 + 字幕 + 封面 + 文案 + 导入说明） |
| `jianying` | `"legacy"` | `"version_limited"` | `true` | `true` | `false` | `false` | 附带 `compat_code: "nle.jianying.v5_limit"`（仅 5.9.x / CapCut） |

### 2.2 `fcpxml` 与 `premiere_xml` 工程生成硬约束

- **音视频联轨**：生成的 `fcpxml` 与 `premiere_xml` 必须同时包含视频轨与对应音频轨，保证导入 Premiere / Resolve 后画面与原声同步可剪。
- **零母版拷贝与 URI 规范**：不拷贝源视频母版，`pathurl` / `src` 指向本地源文件绝对路径的规范 `file://` URL（正确处理 Windows 盘符 `file://localhost/C:/...` 或 RFC 8089 与中文字符 percent-encoding）。
- **有理数帧率精准表达**：支持整数帧率（`24`/`25`/`30`/`50`/`60`）与 NTSC 丢帧/分数帧率（`23.976` → `24000/1001`、`29.97` → `30000/1001`、`59.94` → `60000/1001`），FCPXML 使用有理数分数时间基（如 `1001/30000s`），Premiere XMEML 使用 `timebase` + `ntsc` 标志，严防 YouTube 29.97fps 等长视频导入后音画漂移。

### 2.3 单/多选粗剪时间轴与伴生对齐 `.srt` 契约

- **多选粗剪时间轴 RPC 扩展**：
  - `service.py:clip_deliver` additive 新增可选参数：`candidate_ids: list[str] | None = None`、`order_mode: str = "timeline"`；
  - 兼容规则：仅传 `candidate_id` 时归一化为 `[candidate_id]`；同时传 `candidate_ids` 时校验非空且归属同一 `project_id`；
  - 排序规则：`order_mode = "timeline"`（默认）按候选片段原片 `start_ms` 升序排列，`order_mode = "selection"` 按传入 `candidate_ids` 顺序排列；多段在 NLE 时间轴上首尾无缝拼接为连续时间线。
- **伴生 0 点对齐 `.srt`**：
  - 导出 `fcpxml` / `otio` / `premiere_xml` 时，若项目存在可用字幕，自动在工程文件同目录生成同名伴生 `<工程名>.srt`；
  - 时间戳按交付时间轴 `00:00:00,000` 重新映射（多段拼接时逐段裁剪落在 `[seg.start_ms, seg.end_ms]` 内的字幕并累加前序片段时长偏移）；
  - 结果 `files` 清单包含工程文件与 `.srt`，`notes`（及对应 `note_code`）明确提示「字幕样式不跟随，直接将伴生 `.srt` 拖入 NLE 字幕轨即可」。

---

## D3｜YouTube 一等公民：数据模型、采集管线、字幕策略与代理反风控（Q3 = A, Q5 = A, Q7）

### 3.1 数据库 Schema 升级（`SCHEMA_VERSION = 8`）

- **`wb_project` 表扩展**：在 `video_workbench/infra/db.py` 将 `SCHEMA_VERSION` 升至 `8`，新增 `_V8_COLUMNS` 并登记至 `_ALL_COLUMN_BUCKETS`（同步更新既有钉死版本号的回归测试如 `tests/wb/test_publish_local_video.py`）：
  - `platform TEXT`（规范值：`"bilibili"` / `"youtube"` / `"local"`）；
  - `external_id TEXT`（YouTube 视频 ID / Playlist ID 等外部唯一标识，**绝不复用或污染 `bvid` 列**）；
  - `source_url TEXT`（标准化后的原始来源 URL）；
  - 新增索引 `idx_wb_project_external ON wb_project(platform, external_id)`。
- **历史行向后兼容**：老库迁移不回写强校验空值，读侧按「`platform` 非空取 `platform`，否则 `bvid` 非空判 `"bilibili"`，其余判 `"local"`」无损兼容。

### 3.2 去重、侧车与下载管线解耦

- **仓储与目录侧车**：`infra/repo.py` 新增 `project_find_by_external(platform, external_id)`；`core/layout.py` 侧车 `source.wb.json` additive 扩展 `platform`、`external_id`、`chapters` 字段，目录模板继续按 `{channel_or_up}/{collection}/{title}` 组织。
- **下载 Worker 解耦**：`workers/download_worker.py` 移除「无 `bvid` 直接抛 `VALIDATION`」的硬耦合：
  - B 站项目继续走 `bvid + cid` 查重与 `bilibili.com/video/{bvid}`；
  - YouTube 项目按 `(platform, external_id)` 去重与复用已有目录，下载 URL 取规范化 `source_url`。

### 3.3 解析、Playlist 与 Chapters 提取

- **`core/resolver.py` 扩展**：
  - `identify()` / `resolve()` 支持识别 YouTube 单视频（`youtube.com/watch?v=`、`youtu.be/`、`youtube.com/shorts/`、`youtube.com/live/`）与播放列表（`youtube.com/playlist?list=`）；
  - 通过独立子进程调用 `yt-dlp --dump-single-json --no-download`（Playlist 使用 `--flat-playlist`）解析标题、频道名（映射 `up_name`）、时长、封面、`chapters` 章节列表，以及可用官方人工字幕轨（`subtitles`）与自动字幕轨（`automatic_captions`）元数据；
  - `COVER_HOSTS` 补充 `"ytimg.com"`、`"ggpht.com"`，确保 YouTube 封面经 `normalize_cover()` 合法透传至受 CSP 保护的渲染端。

### 3.4 字幕来源与仅字幕轻量总结（Q3 + Q7）

- **来源枚举扩展**：`core/summary_source.py` 在 `ORIGINS` 中新增 `"youtube_human"`（映射 `Bundle.source_kind = "subtitle_human"`）与 `"youtube_auto"`（映射 `Bundle.source_kind = "subtitle_ai"`），配合各自真实的可信度与风险描述喂入总结模型。
- **字幕复用 vs Whisper 策略**：
  1. 检测到官方人工字幕时：**默认直接复用官方人工字幕，跳过本地 Whisper**；
  2. 仅有自动生成字幕（auto-caption）时：**默认仍走本地 Whisper 转录**，但界面与任务参数提供显式开关允许用户手选「跳过 Whisper，直接复用自动字幕」；
  3. **多语种人工字幕优先级**：默认按 **`视频原声语言（original） → 中文（zh-Hans / zh-Hant / zh） → 英文（en）`** 自动选轨，并在解析预览界面允许用户手动切换目标音轨/字幕轨。
- **YouTube 仅字幕轻量总结**：
  - 对齐既有 B 站轻量总结体验，支持在不下载源视频的前提下，通过 `yt-dlp --skip-download --write-subs`（用户手选时含 `--write-auto-subs`）抓取 VTT/SRT；
  - 对 YouTube 常见滚动重复字幕（rolling captions）做时间轴去重与断句清洗后落盘 `transcript.json`（标记 `origin = "youtube_human" | "youtube_auto"`），直接进入总结台与笔记导出。

### 3.5 代理与反风控边界（Q5 = A）

- **`DownloadConfig` 新增字段**（落盘于阶段 0 建立的 `~/.video-workbench/workbench.json`）：
  - `proxy: str = ""`：留空时默认继承进程环境 `HTTP_PROXY` / `HTTPS_PROXY`；非空时显式传参 `yt-dlp --proxy <value>`（同步应用于解析、字幕抓取与视频下载）；
  - `youtube_cookies_file: str = ""`：支持用户指定导出的 Netscape 格式 `cookies.txt` 路径（透传 `--cookies`），与 B 站 `key.bin` 加密凭据彻底隔离。**明确不做 `--cookies-from-browser`**（规避 Windows Chrome App-Bound Encryption 导致的频繁失败与支持噪音）。
- **错误分类补齐**：`core/downloader.py:_FAILURE_PATTERNS` 增补结构化错误分类与 `msg_code`：
  - Bot 验证（`Sign in to confirm you're not a bot`）→ `AUTH_REQUIRED`（`err.YT_BOT_CHECK`，引导配置 YouTube `cookies.txt`）；
  - 年龄限制（`Sign in to confirm your age`）→ `AUTH_REQUIRED`（`err.YT_AGE_RESTRICTED`）；
  - 会员专属 / 私享视频（`Join this channel` / `Private video`）→ `AUTH_REQUIRED` / `NOT_FOUND`（`err.YT_PRIVATE`）。全链路无 raw traceback 泄漏。

---

## D4｜知识出口闭环：Markdown / Obsidian 带图笔记包（Q4 = A, Q8）

### 4.1 按 `summary.timeline` 精准抽帧与抽稀降级

- **按需高精度抽帧**：在 `video_workbench/core/frames.py` 新增按时间戳列表精准抽帧函数（如 `extract_at_timestamps`），导出笔记时从本地源视频按 `summary.timeline` 对应时刻抽取单帧 JPEG 落盘至 `assets/frame_{idx:03d}_{mm}m{ss}s.jpg`。
- **导出截图规格**：导出笔记用的截图宽度设为 **`1280px`**（JPEG `quality = 85`），确保 PPT 文字、终端命令与代码清晰可读（不影响总结阶段给 LLM 使用的 `FRAME_WIDTH = 480` 内存帧采集）。
- **超限抽稀规则**：默认 `max_frames = 16`（可通过 RPC 参数覆盖）。当时间线节点数超过 `max_frames` 时，采用「**强制保留首尾节点 + 中间节点按时间跨度均匀抽稀**」算法，避免超长视频前段占满配额、后半段全空。
- **无源视频平滑降级**：对于「YouTube 轻量总结」或「无本地源视频的 B 站轻量总结」，若本机无源视频，优先尝试复用已有 B 站本地 videoshot 缓存或自动降级为纯文本 Markdown 导出，并在返回 `notes` / `note_code` 中明确告知原因，不阻断导出。

### 4.2 文档格式、YAML Frontmatter 与时间戳反链

- **YAML Frontmatter 字段契约**：固定包含 `title`、`source_url`、`platform`、`author`、`duration`、`role`、`model`、`summary_version`、`exported_at`、`tags`。
- **时间码反链规则**：
  - B 站来源：`https://www.bilibili.com/video/{bvid}?t={sec}`（分 P 时附带 `p={page_no}`）；
  - YouTube 来源：`https://youtu.be/{external_id}?t={sec}`；
  - 本地导入视频：保留 `[mm:ss]`（或 `[h:mm:ss]`）文本锚点。
- **图片引用**：正文使用标准 Markdown 相对路径 `![{caption}](assets/frame_001_03m12s.jpg)` 紧跟在对应时间线节点下，Obsidian / Typora / Notion / VS Code 开箱渲染。

### 4.3 输出形态、合集支持与新增 RPC

- **双输出形态 + 合集支持**：
  - `format = "folder"`：导出为自包含目录（`<标题>.md` + `assets/`）；
  - `format = "zip"`：打包为标准 `.zip`（压缩包内强制使用 POSIX `/` 路径分隔符，确保跨平台解压无斜杠异常）；
  - **合集综述导出**：当入参为 `collection_id`（`scope = "collection"`）时，通过同一入口导出结构化纯文本 Markdown（含 Frontmatter 与各集索引）。
- **新增 RPC 与前端契约**：
  - `video_workbench/app/service.py` additive 新增 `summary_export(project_id="", collection_id="", summary_id="", format="folder", include_frames=True, max_frames=16, out_dir="")`（对应 RPC 名 `summary.export`），不动既有 `summary.*` 接口；
  - 同步 additive 更新 `desktop/shared/ipc-contract.ts` 与 `desktop/src/i18n/zh-CN.ts`。

---

## D5｜阶段 1 验收门禁（Definition of Done，Q6 = 验收 A）

交付阶段 1 并进入 Phase 2 前，必须满足以下全部可机检与实机验收门槛：

1. **剪映 `11.5.3.14501` 真机实测闭环**：
   - 在本机实装的 **剪映专业版 `11.5.3.14501`** 上完成现 5.9.0 草稿模板导入实测，落盘实测结论报告；UI 交付面板与 `README` 完成版本边界提示与 `JianyingPro` / `CapCut` 目录区分闭环。
2. **专业 NLE 实机导入与自动化校验（验收 A）**：
   - 使用同一多选切片工程导出 `fcpxml`、`otio`、`premiere_xml` 及伴生对齐 `.srt`；
   - 在本机 **Adobe Premiere Pro 2026** 中实机导入 `premiere_xml` + 伴生 `.srt`（覆盖多段拼接与 `29.97` NTSC 帧率样本），验证音视频联轨同步、出入点精准且字幕时间轴零偏移；
   - `fcpxml` 与 `otio` 通过严格自动化校验（XML/DTD/Schema 校验、`opentimelineio` 解析及有理数帧率/多段拼接/字幕偏移 `pytest` 回归）；若后续另装免费版 DaVinci Resolve 则追加实机验证但不硬阻塞本阶段结项。
3. **Markdown / Obsidian 笔记包实测**：
   - 对一条含章节的 30 分钟+ 本地视频分别导出 `folder` 与 `zip` 笔记包，验证 Frontmatter 完整、时间码反链准确、`1280px` 截图与 16 张抽稀规则正常、本地 Markdown 阅读器 100% 正常渲染；
   - 验证「YouTube 轻量总结无源视频降级」与「合集综述纯文本导出」均正常可用。
4. **YouTube 全链路实测**：
   - 1 条带官方人工字幕与 Chapters 的 YouTube 长视频完整走通「仅字幕轻量总结」与「下载 + 复用原声人工字幕」；
   - 1 条仅自动字幕视频验证「默认本地 Whisper」与「手选跳过 Whisper 复用 auto-caption」双路径；
   - Playlist 解析、代理/Cookie 透传，以及 `bot_check` / `age_restricted` / `private` 异常错误码（`msg_code`）均清晰可读且无 raw traceback。
5. **全仓工程静态与回归门禁**：
   - `.venv/Scripts/python.exe -m pytest tests/wb -q` 全绿（含 `SCHEMA_VERSION = 8` 迁移与旧库兼容回归）；
   - `.venv/Scripts/ruff.exe check .` 与 `.venv/Scripts/ruff.exe format --check --diff .` 通过；
   - `desktop/` 下 `npm run typecheck` 0 报错、`scripts/check_colors.py --root desktop/src` 返回 0；
   - `git diff` 确认 `bili_scribe/**` 与 6 份 `video_workbench/resources/prompts/*.txt`（及 vendored 锁定文件）字节哈希零变动。
