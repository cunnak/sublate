# Sublate · 扬弃 *（原 VideoWorkbench）*

[English](README.md) | **简体中文**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Platform: Windows x64](https://img.shields.io/badge/platform-Windows%20x64-0078D6.svg)](#平台支持)
[![MCP: stdio](https://img.shields.io/badge/MCP-stdio-4B32C3.svg)](#给-agent-的-mcp-服务)
[![Releases](https://img.shields.io/github/v/release/cunnak/videoworkbench?label=release)](https://github.com/cunnak/videoworkbench/releases)

## 三秒定位

**Sublate（扬弃 · 否定冗余、保留精华、提炼升维）— 为深度创作者打造的本地优先 AI 视频工作台**

一个桌面窗口，把一条视频从链接推到可交付的剪辑决策表：下载、转录、字幕、总结、切片、合并，然后交一份真正的 NLE 工程给达芬奇 / Premiere / Final Cut，再交一份 Obsidian 就绪的笔记包给你的知识库。全部在本机跑：没有账号、不上传云端、零遥测、零 TCP 监听。

## 流水线总览

```mermaid
flowchart LR
    A[采集 Ingest] --> B[本地转录 Local ASR]
    B --> C[字幕 Subtitles]
    B --> D[AI 总结 + Obsidian]
    D --> E[源时间轴切片 + NLE]
    C --> E
    E --> F[合并 Merge]
    F --> G[人工把关的 B 站草稿]
```

左栏六个阶段，顺序固定：**新建采集** → **素材库** → **字幕台** → **总结台**（内含「发布到 B 站」子视图）→ **切片台** → **合并导出**，底部固定「设置」。

## 为什么是 VideoWorkbench

这个方向已经有好工具了。下面是一份诚实的差异表 —— 包括它做不到的地方。

| 对比对象 | 它做得好的 | VideoWorkbench 的差异 |
|---|---|---|
| **AutoClip**（`zhouxiaoka/autoclip`，MIT，Tauri + React + FastAPI） | 高光切片做得很完整，36 套动效模板，`uvx` 一行起，带 MCP 入口 | VideoWorkbench 把**整条**流水线放在一个窗口里，含本地转录、字幕编辑、笔记导出与 NLE 交付；它不止做高光，交付形态是 Windows 安装包而不是一条 `uvx` 命令 |
| **OpenShorts**（`mutonby/openshorts`，MIT） | Docker 优先部署，可选托管云服务，支持 MCP | VideoWorkbench 完全没有云端层 —— 没有要部署的服务、没有订阅、没有上传。它是原生 Windows 桌面应用，零 TCP 监听 |
| **BiliNote**（`JefferyHcool/BiliNote`，MIT） | B 站 / YouTube 笔记做得扎实，LLM 总结好用 | VideoWorkbench 在笔记之外还往下走到字幕质检、切片选段与 NLE 工程导出，并输出带 1280px 截帧与时间码反链的 Obsidian 笔记包 |
| **OpusClip / Descript**（商业 SaaS） | 自动切片质量第一梯队，模型预算充足，团队协作完整 | VideoWorkbench 免费、MIT、可离线、代码全可查。它的切片质量不会开箱就追平对方 —— 这是「纯本地、零成本、零上传」的代价 |
| **达芬奇 / Premiere / 剪映** | 真正的剪辑、调色、音频、交付 | VideoWorkbench 不是剪辑器，也不打算是。它把枯燥的前半段（下载 → 文字稿 → 字幕 → 总结 → 粗剪）做完，然后把一份**真正的**工程文件交给你的剪辑软件 |

有意**不做**的事：复刻完整 NLE、任何形式的自动发布、内置语音模型、解密剪映 6.0+ 草稿。

## 三分钟上手

### 方式一 —— 安装包（Windows 推荐）

1. 从 [Releases](https://github.com/cunnak/videoworkbench/releases) 下载 `VideoWorkbench-Setup-<version>-win-x64.exe`。
2. 用同版 `SHA256SUMS.txt` 核对 SHA256，步骤见 [SECURITY.md](SECURITY.md)。
3. 运行安装包。LGPL FFmpeg 已内置，装完即可下载 / 转录 / 导出 / 合并。
4. 打开后贴一条 B 站或 YouTube 链接（或选本地文件），点**转录**。语音模型首次使用时下载（默认 `large-v3-turbo`，约 1.6 GB）—— 这是唯一的大体积下载。

**首次运行会被 Windows SmartScreen 拦一下。** 这是个人开源项目，没有商业代码签名证书，二进制还没有信誉积累 —— SmartScreen 判的是「发布者未知」，不是「查出了恶意代码」。核对完第 2 步的 SHA256，点**更多信息 → 仍要运行**。SmartScreen 能说明什么、不能说明什么，以及如何独立校验发行物，见 [SECURITY.md](SECURITY.md)。

### 方式二 —— 从源码跑

```bash
git clone --recurse-submodules https://github.com/cunnak/videoworkbench.git
cd videoworkbench

python -m venv .venv
. .venv/Scripts/activate                                # Windows
pip install -r third_party/bili-scribe/requirements.txt  # 上游 bili-scribe 依赖
pip install -r requirements-wb.txt                       # 工作台依赖
pip install -r requirements-dev.txt                      # 测试与静态检查工具
pip install pytest                                      # 三份 requirements 里都没有它
python -m playwright install chromium                    # 不装则浏览器验收用例静默 skip（skip 不是通过）

python scripts/link_bili_scribe.py                       # 建联接：third_party/bili-scribe -> ./bili_scribe

cd desktop && npm ci && cd ..

cd desktop && npm run build && npm start                 # 主桌面壳（Electron）
```

**`python scripts/link_bili_scribe.py` 这一步不能省。** 上游包本体是 submodule `third_party/bili-scribe`，但 `video_workbench` 和整个测试套件都按「仓库根下有顶层 `bili_scribe/` 包」来 import。这个脚本建的是 Windows 目录联接 —— 文件层面就是那个目录本身，不是复制品，所以真源仍然只有一份。跳过它，后端第一次启动就会死在 `ModuleNotFoundError: bili_scribe`。

`npm start` 拉起 Electron 桌面壳，它再用本机解释器启动 `video_workbench.desktop --sidecar-pipe <name>`。要换解释器就设 `WB_PYTHON_EXE=C:\path\to\python.exe`。旧的 `python -m video_workbench.desktop`（pywebview）入口还在，但那是遗留自检外壳，不是对外发行的那一个。

完整的源码环境、实测能过的测试与静态检查命令、以及打包步骤见 [docs/development.md](docs/development.md)。

### 跑通一单的最短路径

1. **新建采集** —— 贴 BV / av / ep / ss / 合集链接、YouTube 视频或 Playlist 链接，或「选本地文件」导入；
2. **素材库** —— 选一条 →「转录」→ 进「字幕」改文本、跑质检；
3. **总结台** —— 生成，挑一版满意的「按这个改」微调；
4. **切片台** —— 生成候选 → 改切点（2 秒磁吸、±1 帧）→ 预览 → 导出 → 「交付」成 NLE 工程；
5. **合并导出** —— 把几条成片拼成一条；规格不一致会自动转精确重编码；
6. **发布** —— 从总结生成草稿 → 过三关（内容 / 账号 / 节奏）→ 勾确认 → 发笔记。**只有发布不可撤销**，其余每一步都能改。

## 它实际能做什么

### 输入

- **B 站** —— BV / av / ep / ss / 合集链接，可选登录态画质。
- **YouTube 一等公民** —— 单视频（`watch?v=`、`youtu.be/`、`shorts/`、`live/`）与播放列表（`playlist?list=`）。解析时读取并保存 Chapters。检测到官方人工字幕时默认复用（按原声 → 中文 → 英文选轨），跳过本地 Whisper；只有自动字幕时才默认走本地 Whisper，界面另提供「复用自动字幕」开关。
- **本地视频与音频文件。**

### 本地转录与字幕

faster-whisper 在本机跑。有 N 卡就走 CUDA，没有就退回 CPU 并限制线程数，同时在任务备注里记 `gpu_fallback`。字幕编辑含质检、AI 辅助优化、翻译（可双语输出与术语表）与样式预设。

### 总结与 Obsidian 笔记包

总结走你自己配的大模型 —— 本地 Ollama / LM Studio 端点零密钥可用，任何 OpenAI 兼容网关也能 BYOK。总结语言跟随界面、跟随素材原语言，或显式指定 `zh-CN` / `en-US`。

**导出笔记包**产出 `<标题>.md` + `assets/` 目录（或同结构的 zip）：

- 按总结时间线抽帧，默认上限 16 张（RPC 上限 64），首尾必留，导出宽 **1280px**、JPEG quality 85，文件名 `frame_{idx:03d}_{mm}m{ss}s.jpg`；
- 固定 **10 键 frontmatter**：`title`、`source_url`、`platform`、`author`、`duration`、`role`、`model`、`summary_version`、`exported_at`、`tags`；
- **时间码反链** —— B 站 `https://www.bilibili.com/video/{bvid}?t={sec}`（分 P 追加 `&p={page_no}`）、YouTube `https://youtu.be/{external_id}?t={sec}`、本地视频保留 `[mm:ss]` / `[h:mm:ss]` 文本锚点；
- **合集综述 MOC** —— 跨合集 / Playlist 生成总览，导出为 frontmatter + 总览正文 + 可点击的分集索引。

### NLE 交付 —— 5 通道，默认 FCPXML

| 通道 | 目标 | 时间轴 | 多选拼接 | 说明 |
|---|---|---|---|---|
| `fcpxml`（默认） | FCPXML 1.10，达芬奇 / Premiere 等可导入 | 有 | 有 | 音视频联轨 |
| `otio` | OpenTimelineIO，达芬奇等 | 有 | 有 | 音视频联轨 |
| `premiere_xml` | Adobe Premiere Pro XMEML v4 | 有 | 有 | 音视频联轨 |
| `bundle` | 通用降级包（素材 + 字幕 + 文案） | — | — | 会复制素材 |
| `jianying` | 剪映草稿 | 有 | — | 仅面向剪映 5.9.x / CapCut 国际版 |

专业通道不内嵌字幕轨；项目有字幕时会生成同目录同名 `.srt`（按片段 0 点对齐）。**剪映 6.0+ 草稿只做只读探测 —— 不解密、不逆向、不破解。**

### 给 Agent 的 MCP 服务

独立 stdio 进程暴露 12 个工具：`get_workbench_info`、`list_projects`、`get_project`、`ingest_video`、`transcribe_video`、`summarize_video`、`extract_clips`、`export_subtitle`、`export_nle`、`export_markdown_note`、`get_job_status`、`cancel_job`。

三种拉法指向同一份实现：

| 入口 | 用在哪 |
|---|---|
| `python -m video_workbench.mcp_server` | 开发态（仓库根 `.mcp.json` 配的就是这条） |
| `<install>\resources\sidecar\VideoWorkbenchSidecar.exe --mcp` | 装好的桌面版 |
| `<install>\resources\videoworkbench-mcp.cmd` | 同上，多一层 cmd 壳给只认 `.cmd` 的客户端 |

把下面这段贴进 Claude Code / Cursor / Antigravity 的 `mcpServers`，路径换成你机器上的那一份：

```json
{
  "mcpServers": {
    "videoworkbench": {
      "command": "C:\\Users\\<你>\\AppData\\Local\\Programs\\VideoWorkbench\\resources\\videoworkbench-mcp.cmd",
      "args": []
    }
  }
}
```

这个路径不用自己猜：桌面端**设置 → MCP 接入**会把主进程在本机真实解析出来的启动命令渲染成上面这段 JSON，并给一个**复制 JSON 配置**按钮；同一张卡片还会告诉你当前生效的是上表三条里的哪一条。

从源码跑的话，开发态这条就够了（在仓库根执行）：

```json
{ "mcpServers": { "videoworkbench": { "command": "python", "args": ["-m", "video_workbench.mcp_server"] } } }
```

给 Agent 看的用法说明在 [skills/videoworkbench/SKILL.md](skills/videoworkbench/SKILL.md)。

这条链路的硬边界：纯本地 stdio，**零 TCP 端口监听**；**零 `publish.*` 工具** —— Agent 拿不到发布能力；stdout 只准出现合法 JSON-RPC 行，日志一律走 stderr；握手是懒的，`initialize` / `tools/list` / `ping` 不建库、不写盘。

同一条流水线在命令行也能跑，适合脚本化与批处理：

```bash
python -m video_workbench.cli info                                   # 环境与依赖状态
python -m video_workbench.cli run --url <BV|YouTube 链接>            # 一条命令跑完单稿闭环
python -m video_workbench.cli transcribe <project_id>                # 转录已有项目
python -m video_workbench.cli summarize <project_id> --role <角色>   # 生成总结
python -m video_workbench.cli clip <project_id> --count 6 --export 3 # 选 6 条候选并导出 3 条
```

`--json` 输出一行 JSON、日志走 stderr；`--timeout` 限制等待秒数；`--config` 指向非默认的 `workbench.json`。

### 双语界面

`zh-CN` 与 `en-US` 全站即时热切换，零重启。纯净首次启动按 OS 语言自动初选。

## 隐私与数据

- **零遥测。** 没有统计、没有埋点、没有崩溃上报、没有使用行为上报，也没有任何自建上报端点。
- **零 TCP 监听。** 桌面壳不暴露任何 HTTP / WS 端口。渲染进程与后端只走 Windows 命名管道，媒体读取走只读 `wb-media://` 协议。你可以自己验：`Get-NetTCPConnection -State Listen | Where-Object OwningProcess -in (Get-Process VideoWorkbench,VideoWorkbenchSidecar).Id` 结果应为空。
- **严格 CSP。** 渲染进程是 `connect-src 'none'` —— 页面本身不允许 fetch / XHR / WebSocket。`nodeIntegration` 关闭、`contextIsolation` 开启。
- **数据落点。** 配置 `~/.video-workbench/workbench.json`（单文件、唯一真源、顶层带 `schema_version`），数据库 `~/.video-workbench/wb.db`，B 站凭据 `~/.video-workbench/key.bin`。本项目**绝不创建、绝不写入** `~/.bili-scribe/`。
- **向外说话只由你触发**：下载视频、拉取语音模型、调用你自己配的大模型、检查更新。链路上没有我们的服务器。

威胁模型与漏洞报告流程见 [SECURITY.md](SECURITY.md)。

## 平台支持

**Windows x64** 是受支持的目标。发布流水线在 `windows-latest` 上产出 NSIS 安装包与便携 ZIP，内置 LGPL FFmpeg（零 GPL 二进制），并随附 `SHA256SUMS.txt`。旧的 `pyinstaller` 外壳只用于开发态自检，不是对外发行物。

macOS 与 Linux 未构建、未测试。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/architecture.md](docs/architecture.md) | 进程模型、命名管道传输、Sidecar、字节锁边界、目录图 |
| [docs/development.md](docs/development.md) | 源码环境、测试、静态检查、打包与验收命令 |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 怎么报问题、提需求、交改动 |
| [SECURITY.md](SECURITY.md) | 威胁模型、数据落点、发行物校验 |
| [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) | 内置组件、许可、FFmpeg 来源与哈希 |
| [docs/roadmap/00-overview.md](docs/roadmap/00-overview.md) | 路线图索引 |

## 上游致谢

本项目的总结引擎起源于 [**bili-scribe**](https://github.com/cunnak/bili-scribe)（MIT），以 git submodule 的形式 vendored 在 `third_party/bili-scribe/`。原始流水线设计、角色体系与笔记缓存的功劳属于那边。

两边的关系刻意做得很窄，避免互相污染：

- VideoWorkbench 是独立进程，有自己的配置（`~/.video-workbench/workbench.json`）和自己的数据库，**绝不创建、绝不写入** `~/.bili-scribe/`。
- 少数 vendored 文件与上游原件逐字节锁定，由测试守着。不会为了让某条检查通过去改它们。
- 在 fork 之上长出来的东西 —— Electron 桌面壳、NLE 交付通道、Obsidian 笔记包、MCP 服务、双语界面 —— 都是本仓库的新工作，不是上游代码。

上游项目保持独立可用：装其中一个不会安装或重新配置另一个。

## 许可

MIT —— 见 [LICENSE](LICENSE)。内置第三方组件保留各自许可，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
