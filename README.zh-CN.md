<div align="center">
  <img src="docs/assets/sublate-mark.svg" alt="Sublate Logo" width="96" height="96" />

  <h1>Sublate · 扬弃</h1>
  <p><em>Aufhebung — 否定冗余 · 保留精华 · 提炼升维</em> &nbsp;·&nbsp; <em>原 VideoWorkbench</em></p>

  <p>
    <strong>为深度创作者打造的本地优先 AI 视频工作台。</strong><br/>
    一个离线可用的 Windows 桌面窗口，把长视频从链接推到文字稿、字幕、Obsidian 笔记包与 FCPXML / OTIO 专业剪辑工程。
  </p>

  <p>
    <a href="https://github.com/cunnak/sublate/releases"><img src="https://img.shields.io/github/v/release/cunnak/sublate?label=release&color=5B9BD5" alt="Latest Release" /></a>
    <a href="https://github.com/cunnak/sublate/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/cunnak/sublate/ci.yml?branch=main&label=CI" alt="CI Status" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT" /></a>
    <a href="#平台支持"><img src="https://img.shields.io/badge/platform-Windows%20x64-0078D6.svg" alt="Platform: Windows x64" /></a>
    <a href="#给-agent-的-mcp-服务"><img src="https://img.shields.io/badge/MCP-stdio%20%C2%B7%2012%20tools-4B32C3.svg" alt="MCP: stdio" /></a>
  </p>

  <p>
    <a href="README.md">English</a> &nbsp;|&nbsp; <strong>简体中文</strong>
    &nbsp;&nbsp;·&nbsp;&nbsp;
    <a href="#三分钟上手">快速上手</a>
    &nbsp;·&nbsp;
    <a href="#界面实景">界面截图</a>
    &nbsp;·&nbsp;
    <a href="#给-agent-的-mcp-服务">MCP 与命令行</a>
    &nbsp;·&nbsp;
    <a href="CHANGELOG.md">更新日志</a>
    &nbsp;·&nbsp;
    <a href="SECURITY.md">安全与校验</a>
  </p>

  <br/>

  <img src="docs/assets/zh/demo-zh.gif" alt="Sublate 桌面端全流程演示：字幕台、AI 总结、切片与 NLE 交付、实时皮肤与强调色切换" width="100%" />
</div>

<br/>

## 定位

一个桌面窗口，把一条长视频从链接推到可交付的剪辑决策表：下载、转录、字幕、总结、切片、合并，然后交一份真正的 NLE 工程给 **DaVinci Resolve / Premiere Pro / Final Cut**，再交一份 **Obsidian 就绪的笔记包**给你的知识库。

全部在本机运行：**没有账号、不上传云端、零遥测、零 TCP 监听**。

## 流水线总览

```mermaid
flowchart LR
    A[采集 Capture] --> B[本地转录 Local ASR]
    B --> C[字幕台 + 质检]
    B --> D[AI 总结 + Obsidian]
    D --> E[源时间轴切片 + NLE]
    C --> E
    E --> F[合并 Merge]
    F --> G[人工把关的 B 站草稿]
```

顶部工作台栏固定六个阶段，顺序为：**新建采集** → **素材库** → **字幕台** → **总结台**（内含「发布到 B 站」子视图）→ **切片台** → **合并导出**；右上角提供设置、命令面板与实时皮肤/调色板菜单。

## 界面实景

Sublate 内置三套皮肤（**Studio** 深石墨、**Ark** 纯黑高对比、**Exhibition** 浅色纸感）与「跟随系统」，并提供 8 组预设强调色与自定义取色器 —— 切换配色时窗口、任务栏与 Windows 快捷方式图标会同步重绘。

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/zh/subtitle-studio.png" alt="字幕台（Studio 深色皮肤）" />
      <br/><sub><strong>字幕台与质检（Studio）</strong> — 视频联动定位、实时叠字预览、术语表翻译与质检</sub>
    </td>
    <td width="50%">
      <img src="docs/assets/zh/summary-exhibition.png" alt="总结台（Exhibition 浅色皮肤）" />
      <br/><sub><strong>AI 总结与 Obsidian（Exhibition）</strong> — 多版本草稿、时间线锚点与 1280px 截帧笔记包</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/assets/zh/clips-ark.png" alt="切片台与 NLE 交付（Ark 皮肤）" />
      <br/><sub><strong>切片台与 NLE 交付（Ark）</strong> — 音频波形时间轴、±1 帧精剪与五通道工程交付</sub>
    </td>
    <td width="50%">
      <img src="docs/assets/zh/theme-palette.png" alt="自适应皮肤与自定义调色板" />
      <br/><sub><strong>自适应皮肤与调色板</strong> — Studio / Ark / Exhibition + 自定义强调色并同步系统图标</sub>
    </td>
  </tr>
</table>

## 为什么做 Sublate

这个方向已经有好工具了。下面是一份直接的差异表，包括它做不到的地方。

| 对比对象 | 它做得好的 | Sublate 的差异 |
|---|---|---|
| **AutoClip**（`zhouxiaoka/autoclip`，MIT） | 高光切片完整，36 套动效模板，`uvx` 一行起，带 MCP 入口 | Sublate 把**整条**流水线放在一个窗口里，含本地转录、字幕质检、Obsidian 笔记导出与 NLE 交付；不止做高光，交付形态是 Windows 安装包而不是 `uvx` 服务 |
| **OpenShorts**（`mutonby/openshorts`，MIT） | Docker 优先部署，可选托管云服务，支持 MCP | Sublate 完全没有云端层 —— 不用部署服务、没有订阅、不上传素材，是原生 Windows 桌面应用，零 TCP 监听 |
| **BiliNote**（`JefferyHcool/BiliNote`，MIT） | B 站 / YouTube 笔记扎实，LLM 总结好用 | Sublate 在笔记之外继续走到字幕质检、粗剪选段与 NLE 工程导出，同时输出带 1280px 关键帧与时间码反链的 Obsidian 笔记包 |
| **OpusClip / Descript**（商业 SaaS） | 自动切片质量第一梯队，模型预算充足，团队协作完整 | Sublate 免费、MIT、可离线、代码全可查。它的自动切片质量不会开箱追平商业 SaaS —— 这是纯本地、零成本、零上传的代价 |
| **达芬奇 / Premiere / 剪映** | 真正的剪辑、调色、音频、交付 | Sublate 不是剪辑器，也不打算是。它把枯燥的前半段（下载 → 文字稿 → 字幕 → 总结 → 粗剪）做完，再把一份**真正的**工程文件交给你的剪辑软件 |

有意**不做**的事：复刻完整 NLE、任何形式的自动发布、内置语音模型、解密剪映 6.0+ 草稿。

## 三分钟上手

### 方式一 —— Windows 安装包（推荐）

1. 从 [Releases](https://github.com/cunnak/sublate/releases) 下载 `Sublate-Setup-<version>-win-x64.exe`（或便携包 `Sublate-<version>-win-x64-portable.zip`）。
2. 用同版 `SHA256SUMS.txt` 核对 SHA256，现成的 PowerShell 校验脚本见 [SECURITY.md](SECURITY.md)。
3. 运行安装包。LGPL FFmpeg 已内置，装完即可下载、转录、导出与合并。
4. 打开 **Sublate**，贴一条 B 站或 YouTube 链接（或选本地文件），点**转录**。语音模型首次使用时下载（默认 `large-v3-turbo`，约 1.6 GB），这是唯一的大体积下载。

> **关于 Windows SmartScreen 提示**：本项目是个人维护的开源软件，没有商业代码签名证书，二进制尚未积累发布者信誉，首次运行会被 SmartScreen 拦截提示「未知发布者」。核对完第 2 步的 SHA256 后点**更多信息 → 仍要运行**。完整校验方法与构建溯源说明见 [SECURITY.md](SECURITY.md)。

### 方式二 —— 从源码运行

```bash
git clone --recurse-submodules https://github.com/cunnak/sublate.git
cd sublate

python -m venv .venv
. .venv/Scripts/activate                                # Windows
pip install -r third_party/bili-scribe/requirements.txt  # 上游 bili-scribe 依赖
pip install -r requirements-wb.txt                       # 工作台依赖
pip install -r requirements-dev.txt                      # 测试与静态检查工具
pip install pytest                                      # 三份 requirements 里都没有它
python -m playwright install chromium                    # 不装则浏览器验收用例静默 skip（skip 不是通过）

python scripts/link_bili_scribe.py                       # 建联接：third_party/bili-scribe -> ./bili_scribe

cd desktop && npm ci && npm run build && npm start       # 主桌面壳（Electron）
```

<details>
<summary>为什么 <code>scripts/link_bili_scribe.py</code> 不能省 &amp; 解释器说明</summary>

上游包本体是 submodule `third_party/bili-scribe`，但 `video_workbench` 和整个测试套件都按「仓库根下有顶层 `bili_scribe/` 包」来 import。这个脚本建的是 Windows 目录联接（不是复制品，真源仍只有一份）；跳过它，后端第一次启动就会死在 `ModuleNotFoundError: bili_scribe`。

`npm start` 拉起 Electron 桌面壳，再用本机解释器启动 `video_workbench.desktop --sidecar-pipe <name>`。要换解释器就设 `WB_PYTHON_EXE=C:\path\to\python.exe`。完整的源码环境、测试、静态检查与打包步骤见 [docs/development.md](docs/development.md)。

</details>

### 跑通一单的最短路径

1. **新建采集** —— 贴 B 站（BV / av / ep / ss / 合集）、YouTube 视频或播放列表链接，或选本地文件导入；
2. **素材库** —— 选一条运行**转录**，进**字幕台**改文本、跑质检；
3. **总结台** —— 生成总结，按版本微调，或导出 Obsidian 笔记包；
4. **切片台** —— 生成候选、调切点（2 秒磁吸、±1 帧）、预览、交付为 NLE 工程；
5. **合并导出** —— 把几条成片拼成一条，规格不一致时自动转精确重编码；
6. **发布** —— 从总结生成 B 站草稿，过三关（内容 / 账号 / 节奏）并勾选确认后发出。**只有发布不可撤销**，其余每一步都能改。

## 核心能力

### 输入

- **B 站** —— BV / av / ep / ss / 合集链接，可选登录态画质。
- **YouTube 一等支持** —— 单视频（`watch?v=`、`youtu.be/`、`shorts/`、`live/`）与播放列表（`playlist?list=`）。解析时读取并保存 Chapters；检测到官方人工字幕时默认复用（原声 → 中文 → 英文选轨）跳过本地 Whisper，只有自动字幕时默认走本地 Whisper（界面提供「复用自动字幕」开关）。
- **本地视频与音频文件。**

### 本地转录与字幕

`faster-whisper` 在本机运行。有 N 卡走 CUDA，没有则退回 CPU 并限制线程数，同时在任务备注记 `gpu_fallback`。字幕编辑含质检、AI 辅助优化、翻译（可双语输出与术语表）与样式预设。

### AI 总结与 Obsidian 笔记包

总结走你自己配的大模型 —— 本地 **Ollama / LM Studio** 端点零密钥可用，任何 OpenAI 兼容网关也能 BYOK。总结语言跟随界面、跟随素材原语言，或显式指定 `zh-CN` / `en-US`。

**导出笔记包**产出 `<标题>.md` + `assets/` 目录（或同结构的 zip）：

- 按总结时间线抽帧，默认上限 16 张（RPC 上限 64），首尾必留，导出宽 **1280px**、JPEG 质量 85（`frame_{idx:03d}_{mm}m{ss}s.jpg`）；
- 固定 **10 键 frontmatter**：`title`、`source_url`、`platform`、`author`、`duration`、`role`、`model`、`summary_version`、`exported_at`、`tags`；
- **时间码反链** —— B 站 `https://www.bilibili.com/video/{bvid}?t={sec}`（分 P 追加 `&p={page_no}`）、YouTube `https://youtu.be/{external_id}?t={sec}`、本地视频保留 `[mm:ss]` / `[h:mm:ss]` 锚点；
- **合集综述 MOC** —— 跨合集 / Playlist 生成总览，导出 frontmatter + 总览正文 + 可点击分集索引。

### NLE 交付 —— 5 通道，默认 FCPXML

| 通道 | 目标 | 时间轴 | 多选拼接 | 说明 |
|---|---|---|---|---|
| `fcpxml`（默认） | FCPXML 1.10，达芬奇 / Premiere / Final Cut | 有 | 有 | 音视频联轨 |
| `otio` | OpenTimelineIO，达芬奇等 | 有 | 有 | 音视频联轨 |
| `premiere_xml` | Adobe Premiere Pro XMEML v4 | 有 | 有 | 音视频联轨 |
| `bundle` | 通用降级包（素材 + 字幕 + 文案） | — | — | 会复制素材 |
| `jianying` | 剪映草稿 | 有 | — | 仅面向剪映 5.9.x / CapCut 国际版 |

专业通道不内嵌字幕轨；项目有字幕时会生成同目录同名 `.srt`（按片段 0 点对齐）。**剪映 6.0+ 草稿只做只读探测 —— 不解密、不逆向、不破解。**

### 给 Agent 的 MCP 服务

独立 `stdio` 进程暴露 **12 个非发布工具**：`get_workbench_info`、`list_projects`、`get_project`、`ingest_video`、`transcribe_video`、`summarize_video`、`extract_clips`、`export_subtitle`、`export_nle`、`export_markdown_note`、`get_job_status`、`cancel_job`。

> *历史路径说明*：为保持跨版本配置与脚本兼容，内部 Python 包名（`video_workbench`）、Sidecar（`VideoWorkbenchSidecar.exe`）、MCP 垫片（`videoworkbench-mcp.cmd`）与用户数据目录（`~/.video-workbench/`）沿用原标识符。

| 入口 | 用在哪 |
|---|---|
| `python -m video_workbench.mcp_server` | 开发态（仓库根 `.mcp.json` 配的就是这条） |
| `<install>\resources\sidecar\VideoWorkbenchSidecar.exe --mcp` | 装好的桌面版 |
| `<install>\resources\videoworkbench-mcp.cmd` | 同上，多一层 `.cmd` 壳给只认 `.cmd` 的客户端 |

贴进 Claude Code / Cursor / Antigravity 的 `mcpServers` 即可，路径不用自己猜 —— 桌面端**设置 → MCP 接入**会渲染出本机真实路径并提供**复制 JSON 配置**按钮：

```json
{
  "mcpServers": {
    "sublate": {
      "command": "C:\\Users\\<你>\\AppData\\Local\\Programs\\Sublate\\resources\\videoworkbench-mcp.cmd",
      "args": []
    }
  }
}
```

从源码运行（在仓库根执行）：

```json
{ "mcpServers": { "sublate": { "command": "python", "args": ["-m", "video_workbench.mcp_server"] } } }
```

给 Agent 看的完整协议说明在 [skills/videoworkbench/SKILL.md](skills/videoworkbench/SKILL.md)。硬边界：纯本地 `stdio`、**零 TCP 端口监听**、**零 `publish.*` 工具**、stdout 只出合法 JSON-RPC 行、日志一律走 stderr、懒握手（`initialize` / `tools/list` / `ping` 不建库不写盘）。

### 命令行接口

```bash
python -m video_workbench.cli info                                   # 环境与依赖状态
python -m video_workbench.cli run --url <BV|YouTube 链接>            # 一条命令跑完单稿闭环
python -m video_workbench.cli transcribe <project_id>                # 转录已有项目
python -m video_workbench.cli summarize <project_id> --role <角色>   # 生成总结
python -m video_workbench.cli clip <project_id> --count 6 --export 3 # 选 6 条候选并导出 3 条
```

`--json` 输出一行 JSON、日志走 stderr；`--timeout` 限制等待秒数；`--config` 指向非默认的 `workbench.json`。

### 双语界面与自适应主题

`zh-CN` 与 `en-US` 全站即时热切换，零重启（纯净首次启动按系统语言初选）。内置 `Studio` / `Ark` / `Exhibition` / `System` 皮肤与 8 组强调色 + 自定义取色器，窗口、任务栏与 Windows 快捷方式图标实时同步。

## 隐私与数据

- **零遥测。** 没有统计、埋点、崩溃上报或使用行为上报，也没有自建上报端点。
- **零 TCP 监听。** 桌面壳不暴露任何 HTTP / WS 端口。渲染进程与后端只走 Windows 命名管道，媒体读取走只读 `wb-media://`。运行期间可在 PowerShell 自行验证：
  ```powershell
  Get-NetTCPConnection -State Listen | Where-Object OwningProcess -in (Get-Process Sublate,VideoWorkbenchSidecar).Id
  ```
  （结果应为空。）
- **严格 CSP。** 渲染进程锁定 `connect-src 'none'`，页面本身无法发起 fetch / XHR / WebSocket；`nodeIntegration` 关闭、`contextIsolation` 开启。
- **数据落点。** 配置 `~/.video-workbench/workbench.json`（单文件、唯一真源、顶层带 `schema_version`），数据库 `~/.video-workbench/wb.db`，B 站凭据 `~/.video-workbench/key.bin`。Sublate **绝不创建、绝不写入** `~/.bili-scribe/`。
- **向外连接只由你触发**：下载视频、拉取语音模型、调用你自己配的大模型、检查更新。链路上没有我们的服务器。

威胁模型与校验流程见 [SECURITY.md](SECURITY.md)。

## 平台支持

**Windows x64** 是受支持的目标。发布流水线在 GitHub 托管的 `windows-latest` 上产出 NSIS 安装包与便携 ZIP，内置 LGPL FFmpeg（零 GPL 二进制），并随附 `SHA256SUMS.txt`。

macOS 与 Linux 目前未构建、未测试。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/architecture.md](docs/architecture.md) | 进程模型、命名管道传输、Sidecar、字节锁边界、目录图 |
| [docs/development.md](docs/development.md) | 源码环境、测试、静态检查、打包与验收命令 |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 怎么报问题、提需求、交改动 |
| [CHANGELOG.md](CHANGELOG.md) | 版本更新记录 |
| [SECURITY.md](SECURITY.md) | 威胁模型、数据落点、SHA256 与 SmartScreen 校验 |
| [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) | 内置组件、字体许可、FFmpeg 来源与哈希 |
| [docs/roadmap/00-overview.md](docs/roadmap/00-overview.md) | 路线图索引 |

## 上游致谢

本项目的总结引擎起源于 [**bili-scribe**](https://github.com/cunnak/bili-scribe)（MIT），以 git submodule 形式 vendored 在 `third_party/bili-scribe/`。原始流水线设计、角色体系与笔记缓存的功劳属于那边。

两边的边界刻意收窄，避免互相污染：

- Sublate 是独立进程，使用独立配置（`~/.video-workbench/workbench.json`）与数据库，**绝不创建、绝不写入** `~/.bili-scribe/`。
- 少数 vendored 文件与上游原件逐字节锁定，由测试守着。
- 在 fork 之上长出的东西 —— Electron 桌面壳、自适应皮肤与图标、NLE 交付通道、Obsidian 笔记包、MCP 服务、双语界面 —— 都是本仓库的新工作。

## 许可

[MIT](LICENSE)。内置第三方组件与字体保留各自许可，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
