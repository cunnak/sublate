# VideoWorkbench

一个人的视频流水线：**下载 → 转录 → 字幕 → 总结 → 切片 → 合并 → 发布**，全在一个桌面窗口里。

> 仓库根目录的 `README.md` 属于上游 **bili-scribe**。本文只讲 VideoWorkbench 这个桌面工作台。
> Phase 0 之后两者**不共享任何运行时状态**：各有自己的配置、数据库、登录凭据与数据目录。

## 它和 bili-scribe 是什么关系

| | bili-scribe | VideoWorkbench |
|---|---|---|
| 形态 | 命令行 + 本地 HTTP 服务 | Electron 桌面窗口（零 TCP 监听） |
| 代码位置 | `bili_scribe/` | `video_workbench/` + `desktop/` |
| 配置 | `~/.bili-scribe/config.yaml` | `~/.video-workbench/workbench.json`（单文件、唯一真源、顶层带 `schema_version`） |
| 数据库 | `~/.bili-scribe/bili-scribe.db` | `~/.video-workbench/wb.db`（**独立库**，与上游无关） |
| B 站登录凭据 | `~/.bili-scribe/key.bin` | `~/.video-workbench/key.bin`（**独立凭据**，需要自己登一次） |

VideoWorkbench **绝不创建、绝不写入** `~/.bili-scribe/`。唯一的相关行为是：如果那台机器上
**已经存在**旧家，首次启动会做一次**只读导入**——把旧配置里的值读出来、归一成
`workbench.json` 的形状落进自己的家，读完就不再看第二眼。不写回、不改旧文件、不产生 `.bak`，
导入记录留在配置的 `legacy_import` 段（`completed` / `imported_at` / `source_dir`）。

原则：**不改 `bili_scribe/` 的任何业务代码**。需要的能力（下载、摘要、B 站客户端）按函数
导入复用；新功能一律写在 `video_workbench/`。

## 装

### 开发态（源码跑）

```bash
python -m venv .venv
. .venv/Scripts/activate                              # Windows；Linux/macOS 用 .venv/bin/activate
pip install -r third_party/bili-scribe/requirements.txt   # 上游 bili-scribe 的依赖（子模块里的那份）
pip install -r requirements-wb.txt                        # 工作台额外依赖（faster-whisper / yt-dlp / pyinstaller …）
pip install -r requirements-dev.txt                       # 开发与验收工具（pytest-playwright / ruff）
```

Electron 桌面壳另需 Node 依赖：

```bash
cd desktop && npm ci
```

**Windows 发行包内置 LGPL FFmpeg**，开箱即用：`ffmpeg.exe` + `ffprobe.exe` 随安装包落在
`resources\ffmpeg\bin\`，不需要自己另装。想换成本机那份也行——设置页「外部工具 → FFmpeg 路径」
指向自己的 `ffmpeg.exe` 即可覆盖内置版本。内置的是 BtbN 的**零 GPL** 构建（不含 `libx264` /
`libx265`），来源 URL、SHA256 与许可全文见 `THIRD_PARTY_NOTICES.md`。

**语音模型仍按需下载**（那是 1 GB 级权重，装到用户目录更合适）：用体检里的「开始下载」或
`transcribe.model.download` 拉，默认 `large-v3-turbo`，约 1.6 GB，走 `hf-mirror.com`。

## 起

```bash
python -m video_workbench.desktop                 # 正常启动
python -m video_workbench.desktop --check         # 只体检，打一行 JSON 就退出（给脚本用）
python -m video_workbench.desktop --config D:\x\workbench.json   # 指定配置文件（.json 直接读写；给 .yaml 只当只读导入源）
```

窗口 1360×860（最小 1100×720）。左栏六项：新建任务 / 素材库 / 字幕 / 总结 / 切片台 / 合并 / 发布，
底部「设置」；左栏可折叠成 56px 图标条，状态记在 `ui.rail_collapsed`。

## 首次启动会体检六件事

| 项 | 缺了会怎样 |
|---|---|
| 窗口运行库（WebView2） | **Electron 版不需要**：壳自带 Chromium，体检里记 `skipped`。只在 pywebview 开发态才算阻塞（缺了是白窗） |
| FFmpeg | 发行包内置 LGPL FFmpeg，开箱就是 `ok`（来源 `bundled`）。只有自己指了个空目录、又把包里那份删掉才会 `missing`，那时不能下载 / 转录 / 导出 / 合并 |
| 语音模型 | 不能转录，其余照常 |
| CUDA 转录 | 没 N 卡就是 `ok`（默认限线程 CPU）；有卡但 CUDA 环境不全才提示 |
| B 站登录 | 不能下需要登录的画质，本地视频照常 |
| 大模型 | 总结、字幕优化、翻译、文案、画面精析全退成规则兜底 |

体检可以「先这样，进去试试」跳过，之后再从设置页「关于 → 运行环境体检」打开。
跳过这件事记在 `ui.onboarded`，下次不再弹。

## 配置（`~/.video-workbench/workbench.json`，单文件）

配置**只有一个文件、一个 owner**：`~/.video-workbench/workbench.json`，顶层带 `schema_version`。
`save()` 只原子写这一个文件——**绝不生成 `config.yaml`，也绝不产生 `.bak`**。

`config.wb.example.yaml` 是给人看的形状说明。想拿它起手可以 `--config config.wb.example.yaml`：
YAML 只作**只读导入源**，落盘仍是同目录的 `workbench.json`。

> 别拿仓库根的 `config.example.yaml` 当 VideoWorkbench 模板 —— 那是 **bili-scribe 那份**
> （文件头逐字「# bili-scribe 配置示例」）。它的 `llm` 段注释写着「思考模型那段推理**不吃
> `max_tokens`** ……实测设 4096 却跑了 5125 tokens」，与实测相反：`finish_reason=length` 时
> **正文为空**、`reasoning_tokens` 正好等于 `max_tokens`，也就是**吃的**。VideoWorkbench 自己渲染的
> 那段已按实测改过；错的那句留在 bili-scribe 的模板里，因为那份文件归上游、不在本仓的改动范围。

13 段全量：`app` / `ui` / `desktop` / `server` / `llm` / `storage` / `collect` / `download` /
`transcribe` / `subtitle` / `clip` / `publish` / `legacy_import`。

### 从旧家只读导入（一次性）

`workbench.json` 不存在时，`load()` 会依次探测 `~/.video-workbench/config.yaml` 与
`~/.bili-scribe/config.yaml`（含同目录的 `workbench.json` / `workbench.llm.json` sidecar），
**只读**合并 + `migrate_config`，然后一次性原子落盘成 `workbench.json`。此后旧家一个字节都不再被写，
连 `.bak` 都不产生。本次导入的来源路径记在 `cfg.migrated_from`（`ClassVar`，只活在这一轮 load）；
持久记录在配置的 `legacy_import` 段（`completed` / `imported_at` / `source_dir`）。

### 历史沿革：旧家为什么可能带着 Workbench 的键

Phase 0 之前 Workbench 和 bili-scribe **共用** `~/.bili-scribe/config.yaml`，Workbench 往里写过
bili-scribe 不认识的键（`llm.tasks`、`ui.onboarded`、整段 `download:` 等）。bili-scribe 的加载器对
未知键是**报错**而不是忽略，所以那种旧文件会让它起不来。

Phase 0 之后 Workbench **一个字节都不写** `~/.bili-scribe/`，这条污染路径已经断了；如果你的机器上还留着
早年的旧文件，想清理得自己在 bili-scribe 那边删 —— Workbench 不会替你删，也不会再往里写。
`app.migration_notice` / `app.migration_notice.dismiss` 这两个 RPC 现在恒返回空态，只为旧前端兼容保留。

| 段 | 关键项 |
|---|---|
| `app` | `language`（`zh-CN` / `en-US`；纯净首次启动按 OS 语言自动初选，桌面端设置页与向导支持实时热切换、零重启）、`media_server`（auto/file/http） |
| `ui` | `skin`（`ark` 暗 / `exhibition` 亮）、`rail_collapsed`、`onboarded` |
| `desktop` | 桌面壳偏好（窗口尺寸、皮肤、快捷键方案、Dockview 布局、提示音）；`studio` 皮肤写盘时投影成 `ark`，因为 bili-scribe 只认 `ark` / `exhibition` |
| `server` | 仅 `run.py` 调试用，桌面主路径不起 HTTP |
| `llm` | `providers[]`（`id`/`name`/`protocol`/`base_url`/`api_key`/`models[]`）、`active_provider`、`base_url`/`api_key`/`model`（**当前服务商的镜像，别手改**）、`proxy`、`temperature`、`max_tokens`、`thinking`、`timeout_seconds`、`tasks.{summary,collection_overview,translate,clip_analyze,copy,refine,vision}`、`max_input_chars`、`chunk_size`、`chunk_overlap`、`summary_language`（`follow_ui` 跟随界面 / `source` 跟随素材原语言 / `zh-CN` / `en-US`） |
| `storage` | `db_path`、`media_root`、`cache_root`、`models_root`、`ffmpeg_dir`、`retention.{source,audio,frames,subtitle,export}` |
| `collect` | 采集开关（沿用上游） |
| `download` | `quality`（规范值 `4K` / `1080P+` / `1080P` / `720P` / `480P`；旧值 `4k` / `1080p` / `720p` / `480p` / `best` / `360P` 读入时自动归一）、`codec`（h264/hevc/av1）、`proxy`（下载/解析代理，留空继承环境变量）、`youtube_cookies_file`（YouTube 专用 Netscape `cookies.txt`，与 B 站凭据隔离）、`concurrency`（1–8）、`cookies_from`（仅 B 站凭据来源）、`dir_template`、`backend`（`ytdlp`/`bbdown`）、`bbdown_path`、`bbdown_args` |
| `transcribe` | `engine`（faster-whisper）、`model`、`device`（auto/cuda/cpu）、`language`、`vad`、`word_timestamps` |
| `subtitle` | `default_style`、`optimize`、`translate.{target,bilingual,glossary}` |
| `clip` | `highlight_min/max`、`segment_min/max`、`candidate_count`、`snap_tolerance_ms`、`vertical_mode`、`follow_enhance`、`bgm_volume`、`bgm_duck`、`fade_ms` |
| `publish` | `require_confirm`、`min_interval_seconds`、`max_comment_chars`、`disclose_ai`、`auto_comment`（`max_summary_chars` 已随摘要字段下线，只剩兼容位） |
| `legacy_import` | `completed` / `imported_at` / `source_dir`（一次性只读导入的持久记录） |

`llm.tasks.<任务>` 里既能写 `服务商/模型`（`kimi/moonshot-v1-8k`），也能只写模型名
（`deepseek-reasoner`，谁的 `models` 里有它就用谁）；解析只有 `config.resolve_task_model` 一个入口。
模型 id 自带斜杠时（如 `qwen/qwen3-vl-plus`）不会被拆开——前缀不是已知服务商就整串当模型名。

RPC 里跟模型相关的有三个：`llm.test`（发一条最小对话验证这家能不能用）、
模型输出不是严格 JSON 时（例如 `summary_md` 里带裸换行），`video_workbench/infra/jsonfix.py`
会先 `repair_json()` 修（`strict=False` + 去尾逗号 + 剥围栏），修不了就**把上次输出回灌重问一次**；
两次都不行才抛 `LLM_BAD_RESPONSE`，并在 detail 里提示是「截断」还是「格式」。
这条兜底同时挂在候选解析（`core/clipper.py`）与精析解析（`core/clip_refine.py`）上。
`llm.models`（`GET {base_url}/models` 列这家账号能用的模型，供界面「获取可用模型」用；
不需要 `model` 已配好，缺地址/密钥回 `LLM_NOT_CONFIGURED`，地址不支持该接口回 `LLM_BAD_RESPONSE`），
以及 `summary.models`（总结页下拉的数据源：把所有服务商卡展开成 `{spec, provider, provider_name, model}`，
外加 `default`＝`resolve_task_model(llm, "summary")` 的结果）。

`summary.start` / `summary.refine` / `summary.collection.overview` 都收一个可选 `model`：
空串＝跟随设置；`服务商id/模型名` 会走 `parse_model_spec`（斜杠分隔），指名的服务商不存在回 `VALIDATION`；
只写模型名则换模型不换服务商。`summary.refine` 不传时**沿用这一版的模型**，不悄悄换。

`llm.user_agent` 留空用**内置浏览器 UA**（`Mozilla/5.0 … Chrome/141 … Safari/537.36`）。
之所以这么设：Cloudflare 的 1010 规则按客户端指纹判机器人。同一把 key、同一个地址实测——
UA 写 `python-urllib/3.x` 或写 `VideoWorkbench/0.1 …` 一律 403（`blocked access based on your browser signature`），
换成浏览器 UA 就是 200。**把自己程序的名字当 UA 发出去等于自报脚本**，所以默认值不能是程序名。
仍被拦时只剩两条：`llm.proxy` 走代理出口，或换一个更新的浏览器 UA。改完重启生效。
403 与 401 已经分开：401 是 `LLM_AUTH`（key 不对），403 是 `LLM_FORBIDDEN`（网关/权限拒绝）。

`llm.extra_headers`（`dict[str, str]`）给需要私有请求头的网关用：Azure 的 `api-version`、
自建网关的 `x-tenant` 之类，界面上是「上下文与长素材 → 额外请求头」，一行一个 `名字: 值`。
优先级：`extra_headers` > 自动补的会话头 > 内置 UA（所以填 `User-Agent` 也能覆盖 UA）。
`x-opencode-session` 不用手填——host 含 `opencode.ai` 时程序自动补一个进程内稳定的
`wb-<uuid4 前 16 位>`（这一家缺它直接回 400 `MissingSessionID`，不补就根本用不了）。
头名与值都不许含 CR/LF（`validate()` 会拒），防头注入。

`tasks.vision` 留空会自动回落到 `llm.model`——**只有真能收图的多模态模型**才配这一项，
否则画面精析会自动跳过（跳过写进任务备注，不会假装跑过）。

`download.backend` 默认 `ytdlp`。`bbdown` 只是**手动兜底**：yt-dlp 失败后，在新建任务页
「最近下载」里点「用 BBDown 重试」才走它，不会自动切。`bbdown_path` 留空则按
`tools/BBDown.exe` → `PATH` → 当前目录找，找不到就不显示那个按钮。

## 跑一单（最短路径）

1. **新建任务**：贴 BV / av / ep / ss / 合集链接、YouTube 视频或 Playlist 链接，或「选本地文件」导入；
2. **素材库**：选一条 →「转录」（首次要下模型）→「字幕」进去改文本、跑质检；
3. **总结**：生成，挑一版「按这个改」微调；
4. **切片台**：生成候选 → 改切点（2 秒磁吸、±1 帧）→ 预览 → 导出（可 9:16 竖屏、可烧字幕、
   可配 BGM 与人声闪避）→ 「交付」成 FCPXML 工程 / 达芬奇 OTIO / Premiere XML / 通用降级包 /
   剪映草稿（默认 FCPXML）；专业通道支持多选拼接并生成伴生 `.srt` 字幕；
5. **合并**：把几条成片拼成一条（预检规格不一致会自动转精确重编码）；
6. **发布**：从总结生成草稿 → 三关检查（内容 / 账号 / 节奏）→ 勾确认 → 发笔记；
   **只有发布不可撤销**，其余每一步都能改。

详细操作见 [`docs/用户手册.md`](docs/用户手册.md)。

## YouTube 一等公民（Phase 1）

- **链接与条目**：支持单视频（`youtube.com/watch?v=`、`youtu.be/`、`shorts/`、`live/`）与播放列表（`playlist?list=`）；Playlist 解析后在采集页按视频条目列出并勾选。YouTube 项目用 `platform=youtube` + `external_id` 标识，不占用 B 站 `bvid`。
- **Chapters**：解析时读取并保存章节标题与起止时间（项目侧车 `source.wb.json` 的 `chapters` 字段），供后续按章节整理。
- **字幕策略**：检测到官方人工字幕时默认复用（按原声 → 中文 → 英文选轨），跳过本地 Whisper；只有自动字幕时默认走本地 Whisper，界面提供「复用自动字幕」开关，勾选后才直接使用 `youtube_auto`。
- **轻量总结**：总结台「轻量总结」走 `summary.light.probe` → `summary.light.prepare`，不下载源视频，只获取所选字幕轨；YouTube 链接不要求 B 站登录态。
- **下载与网络**：设置页 Tab 7「下载与网络」集中管理 `download.proxy` 与 `download.youtube_cookies_file`。代理留空时继承 `HTTP_PROXY` / `HTTPS_PROXY`；YouTube cookies 使用 Netscape 格式 `cookies.txt`（`fs.pick` 选择 `.txt`），与 B 站 `cookies_from` / `key.bin` 完全隔离，不使用 `--cookies-from-browser`。
- **错误提示**：Bot 验证、年龄限制、频道会员/私享视频等返回结构化 `msg_code`（`err.YT_BOT_CHECK` / `err.YT_AGE_RESTRICTED` / `err.YT_PRIVATE`），界面不暴露 raw traceback。

## Markdown / Obsidian 带图笔记包

- **入口**：总结台每版总结的「导出笔记包」调用后端 `summary.export`（RPC 基线 150 条），不再用前端 Blob 直接下载。
- **输出形态**：`format=folder` 生成 `<标题>.md` + `assets/`；`format=zip` 打包同结构，压缩包内统一 POSIX `/` 路径。
- **截图规则**：默认 `max_frames=16`（RPC 上限 64），按 `summary.timeline` 的时间点抽帧，首尾必留，中间按时间跨度均匀抽稀；导出图宽 **1280px**、JPEG quality 85，文件名为 `frame_{idx:03d}_{mm}m{ss}s.jpg`。总结阶段给模型看的 480px 内存帧不受影响。
- **Frontmatter**：固定 10 个键——`title`、`source_url`、`platform`、`author`、`duration`、`role`、`model`、`summary_version`、`exported_at`、`tags`。
- **时间码反链**：B 站为 `https://www.bilibili.com/video/{bvid}?t={sec}`（分 P 追加 `&p={page_no}`）；YouTube 为 `https://youtu.be/{external_id}?t={sec}`；本地视频保留 `[mm:ss]` / `[h:mm:ss]` 文本锚点。
- **合集综述 MOC**：总结台「合集综述」子视图可选择合集 / Playlist、生成总览、查看版本并导出 Markdown；导出内容为 Frontmatter + 总览正文 + 分集索引与可点击链接。
- **无源视频降级**：优先复用已有 B 站截图缓存；没有可用源视频时导出纯文本 Markdown，返回的 `notes` / `note_code` 会说明原因，不阻断导出。

## NLE 交付通道（5 通道，默认 FCPXML）

切片台「交付」默认生成 **FCPXML 工程**；完整通道如下：

| 通道 | 用途 | 时间轴 | 多选拼接 | 说明 |
|---|---|---|---|---|
| `fcpxml`（默认） | FCPXML 1.10，达芬奇 / Premiere 等可导入 | ✓ | ✓ | 音视频联轨 |
| `otio` | OpenTimelineIO，达芬奇等 | ✓ | ✓ | 音视频联轨 |
| `premiere_xml` | Adobe Premiere Pro XMEML v4 | ✓ | ✓ | 音视频联轨 |
| `bundle` | 通用降级包（素材 + 字幕 + 文案） | — | — | 会复制素材 |
| `jianying` | 剪映草稿 | ✓ | — | 仅面向剪映 5.9.x / CapCut 国际版 |

实机样本见 `build/accept/phase1_s1/samples/`。

专业通道不内嵌字幕轨；项目有字幕时会生成同目录同名 `.srt`（按片段 0 点对齐），拖进 NLE 的字幕轨即可。**剪映 6.0+ 草稿只做只读探测，不解密、不逆向、不破解。**

## 命令行（不想开窗口 / 要脚本化）

```bash
python -m video_workbench.cli info                       # 版本、路径、依赖、体检
python -m video_workbench.cli jobs                       # 最近任务
python -m video_workbench.cli run --url BV1xx411c7mD --clips 2 --export 1 --mode fast
python -m video_workbench.cli run --project-id pj_abc --clips 2 --export 1 --mode fast
python -m video_workbench.cli download --url BV1xx411c7mD --quality 720P --backend bbdown
python -m video_workbench.cli transcribe pj_abc
python -m video_workbench.cli summarize pj_abc --role hardcore
python -m video_workbench.cli clip pj_abc --count 3 --export 1 --mode fast
python -m video_workbench.cli merge a.mp4 b.mp4 -o 合并成片.mp4
```

`--json` 让 stdout 只有一行 JSON（进度与日志走 stderr），写在子命令前后都行（`cli --json info`
与 `cli info --json` 等价），`--timeout` 到点只是不再等。
退出码：`0` 成功 / `1` 任务失败（可重试）/ `2` 参数或环境不对（重试没用）/ `3` 取消 / `130` 中断。

## MCP 接入（AI Agent）

MCP 客户端（Claude Desktop / Cursor / Codex 等）只会用 stdio 拉起子进程、逐行读写 JSON-RPC，所以面向 Agent 的入口是一条独立进程，三种拉法指向同一份实现：

| 入口 | 用在哪 |
|---|---|
| `python -m video_workbench.mcp_server` | 开发态（源码跑）；仓库根 `.mcp.json` 里配的就是这一条 |
| `<install>\resources\sidecar\VideoWorkbenchSidecar.exe --mcp` | 装好的桌面版，客户端直接指 exe |
| `<install>\resources\videoworkbench-mcp.cmd` | 同上，多一层 cmd 壳（客户端只认 `.cmd` 时用），它用 `%~dp0sidecar\` 找 exe |

给 Agent 看的用法说明在 `skills/videoworkbench/SKILL.md`（什么时候调哪个工具、参数怎么填）。

对外暴露 12 个工作台工具：`get_workbench_info`、`list_projects`、`get_project`、`ingest_video`、`transcribe_video`、`summarize_video`、`extract_clips`、`export_subtitle`、`export_nle`、`export_markdown_note`、`get_job_status`、`cancel_job`。

安全边界（改这条链路前先读 `video_workbench/mcp_server.py` 的文件头）：

- 纯本地 stdio，**零 TCP 端口监听**：桌面壳那条「零端口、只走管道」的不变量在这条进程上同样成立；
- **零 B 站直发写接口**：12 个工具里没有任何 `publish.*`，Agent 拿不到发布能力；
- stdout 只准出现合法 JSON-RPC 行，日志一律走 stderr —— stdout 混进一行 print，客户端就会把整条连接判成协议错误；
- 懒装配：`initialize` / `tools/list` / `ping` 不建库、不写盘，第一次真干活的调用才装配服务；
- 客户端断开时通常只是关掉 stdin，所以 stdin EOF / KeyboardInterrupt / SIGTERM 三条路都会 cancel 本进程建过的 job 再 `service.close()`，不留僵着的 ffmpeg。

## 质量门（四条命令 + 一条矩阵）

```bash
./.venv/Scripts/python.exe -m pytest tests/wb -q                 # 后端
node tests/wb/frontend_test.js                                   # 前端（jsdom，无需打包）
./.venv/Scripts/python.exe scripts/check_colors.py               # 皮肤：只有 tokens.css 允许写颜色
./.venv/Scripts/python.exe -m video_workbench.desktop --check    # 启动体检（一行 JSON）
./.venv/Scripts/python.exe scripts/accept_p5_matrix.py           # 全量验收矩阵
```

每条验收脚本都用自己的隔离库（`build/accept/isolated/<script>/wb.db`），互不污染。

## 打包

```bash
pyinstaller video_workbench.spec --noconfirm
# → dist/VideoWorkbench/VideoWorkbench.exe（one-folder）
```

这是**旧的 pywebview 壳**，只用于开发态自检与历史回退：**不夹带** FFmpeg、字体、语音模型。
对外发布走下面的 Electron 发行包——那份**内置 LGPL FFmpeg**，语音模型仍按需下载。
`video_workbench.spec` 里 `_WANT` 显式列了 `yt_dlp`（动态导入，PyInstaller 扫不到）。

### Electron 桌面发行包（NSIS 安装包 + 便携 ZIP）

对外发布的桌面壳是 Electron 版（`desktop/`）。一条命令出全部发行物：

```bash
./.venv/Scripts/python.exe scripts/build_desktop_release.py
# → desktop/release/ 下同时产出 NSIS 安装包 .exe、便携 .zip，以及 SHA256SUMS.txt
```

它内部依次做：前置检查 → 准备并校验 LGPL FFmpeg → 构建专用 Sidecar（PyInstaller，
零 `webview` / 零 `av` / 零 GPL 二进制）→ `npm run package:release` → 零 GPL 全目录扫描 →
体积报告。任何一步不合规直接失败，不会产出「看起来能用」的包。

和旧壳的区别：**这个包内置 LGPL FFmpeg**（`resources/ffmpeg/bin/ffmpeg.exe` + `ffprobe.exe`，
BtbN 零 GPL 构建），装完就能下载 / 转录 / 导出 / 合并，不用另装；**语音模型仍按需下载**。

常用开关：

| 开关 | 作用 |
|---|---|
| `--check` | 只跑前置条件与环境校验，几秒出结果，不执行重型构建 |
| `--ffmpeg-dir <PATH>` | 复用本机已有的 LGPL FFmpeg 目录，省掉 170 MB 下载（仍校验 SHA256 与 LGPL 合规） |
| `--skip-sidecar` | 复用已构建的 `desktop/sidecar/`（仍重跑完整性与零 GPL 校验） |
| `--dir-only` | 只出 `win-unpacked/`，用于快速验证 |

产物验收走 `scripts/accept_desktop_package.py`；加 `--no-build` 可直接验收已产出的
`desktop/release/win-unpacked`，不必重新打包。

## 已知问题

| 现象 | 原因 / 办法 |
|---|---|
| 窗口白屏 | WebView2 没装；体检里会标出来 |
| 转录报 `cublas64_12.dll is not found` | cuBLAS 缺；程序自动退回 CPU/int8，日志里有 `notes: gpu_fallback` |
| 唱歌/强背景音乐段落转录为空 | VAD 把音乐判成非语音；自动关 VAD 重跑一次，`notes: vad_fallback` |
| 人脸检测一直「按居中裁切」 | OpenCV 5 没有 Haar 了，改用 YuNet；下载要走代理（`llm.proxy`） |
| 草稿在剪映里字幕样式不是自己设的 | 设计如此：**字幕样式不跟随草稿**，要样式就导出硬字幕；剪映草稿仅面向剪映 5.9.x / CapCut 国际版，剪映 6.0+ 草稿只读探测、不解密 |
| 发布提示「这个视频已经发过笔记了」 | 60 秒节奏按**账号**算，换视频不算换账号 |
| 数据库被占用 | 工作台用自己的 `~/.video-workbench/wb.db`，与 bili-scribe **不共用**；只有同一个工作台被开了两个窗口才会撞，关掉多余那个再来 |
| 大模型只说「内部错误」 | 多半是鉴权 / 限流；设置页「测试连接」会给出具体错误码 |

## 边界（有意不做）

- 不做剪映 / 达芬奇的完整工程复刻；剪映草稿仅面向剪映 5.9.x / CapCut 国际版（剪映 6.0+ 草稿只读探测、不解密 / 不逆向 / 不破解）；专业剪辑走 FCPXML / OTIO / Premiere XML，字幕用伴生 `.srt`（0 点对齐），样式不跟随草稿；
- 不自动发布：AI 产物一律是草稿，没有「关掉确认直接发」的开关；
- 不托管**语音模型**（1 GB 级权重，按需下载到用户目录）；Windows 发行包内置 LGPL FFmpeg 属于随包分发，MiSans / Geist 字体已随包分发并在 `THIRD_PARTY_NOTICES.md` 与「设置 → 关于」中声明；
- 前端没有 Node 构建链：原生 ES Modules + CSS 变量，第三方库放 `web/vendor/`。

## 目录

```text
video_workbench/
  desktop.py            # pywebview 开发态外壳：窗口、js_api、--check
  sidecar_entry.py      # Sidecar 入口：Electron 壳用 Named Pipe 起的那一份（零 webview / 零 .NET 桥）
  config.py             # 单文件 workbench.json 的装载、校验与原子回写（唯一真源）
  app/                  # service.py（RPC 总入口）、rpc.py、jobs.py、events.py、errors.py
  core/                 # resolver/downloader/transcriber/subtitles/summarizer/clipper/
                        # exporter/reframe/merger/publisher/styles/copywriter/cover/
                        # audio_mix/nle/note_export/overview/recovery/subtitle_llm/translator/youtube
  infra/                # db/schema、repo、ffmpeg、llm、models、log、files、cookies
  workers/              # 子进程 worker：asr_worker、download_worker、batch_worker
  resources/prompts/    # 提示词（总结、优化、翻译、切片、精析、选主体…）
  resources/export_templates/jianying/   # 剪映 5.9.0 草稿骨架（从真草稿剥出来的明文模板）
  web/                  # index.html、css/（tokens + 分页样式）、js/（router/pages/components）
desktop/                # Electron 壳：主进程、预加载、React 渲染进程、electron-builder 配置
  electron/             # 主进程、Named Pipe 客户端、job-object.ps1、smoke/
  src/                  # React + TS 渲染进程（pages/ components/ styles/tokens.css）
  e2e/                  # Playwright 端到端与静态扫描脚本（含 scan_bare_cjk.py、scan_preburial.py）
tests/wb/               # pytest 与前端 jsdom 测试
scripts/                # 验收脚本、截图、矩阵、色值检查（check_colors.py、build_desktop_release.py）
docs/                   # 用户手册、验收记录、截图
```

### 本机网关（magpie）

设置页「模型」分区底部有「接入本机 magpie」：一键建卡并拉模型清单
（`base_url=http://127.0.0.1:3425/v1`、`api_key=magpie`、`id=magpie`）。
环回地址的服务商 id 统一是 `local`（不是 sha1），所以 `llm.tasks.*` 里可以写 `local/auto/hy4-preview`。

模型 id 自带斜杠是允许的（`auto/hy4-preview`、`Qwen/Qwen3-VL-Plus`）：
`parse_model_spec()` 只在斜杠前缀**命中已知服务商 id** 时才把它当服务商前缀。

推理型模型在小 `max_tokens` 下只产出 `reasoning_content`、`content=null`。
这种响应会造成 `LLM_EMPTY`（「模型没有返回正文」/「只输出了思考过程」），
不会被当成成功结果写入 `wb_summary` / `wb_subtitle`。`llm.test` 的探测预算固定 512 token。
