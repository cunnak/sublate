# VideoWorkbench GitHub 与市场竞品深度调研

- 日期：2026-12-01
- 调研档位：`deep`
- 时效窗口：2025–2026 一手资料为主（GitHub 数据拉取自 2026-12-01 实时 API）
- 关联上下文：`VideoWorkbench`（本仓 `video_workbench/`，定位「一个人的本地桌面视频流水线：下载 → 转录 → 字幕 → 总结 → 切片 → 合并 → 发布」，MIT 协议，正从 `pywebview` 升级至 Electron + React 19 + TS + Dockview + Python Sidecar，见 [README-VideoWorkbench.md](../../README-VideoWorkbench.md) 与 [decisions-desktop-pro-redesign.md](../decisions-desktop-pro-redesign.md)）

## 顶层结论

GitHub 与商业市场上都有强竞品，且「本地免费 AI 长切短」已在 2025–2026 卷成红海：GitHub 侧 [`zhouxiaoka/autoclip`](https://github.com/zhouxiaoka/autoclip) 已达 19,612 Stars（MIT、Tauri 一体打包且内置 MCP 与 36 款动效模板），[`mutonby/openshorts`](https://github.com/mutonby/openshorts) 达 10,132 Stars，国内垂直工具 [`xixihhhh/hotclip`](https://github.com/xixihhhh/hotclip) 也已做到 Electron + 弹幕热度 + 剪映草稿。

但把「B 站采集 + 多版本知识总结/合集综述 + 字幕台 + 源时间轴切片/合并 + 达芬奇 OTIO/剪映草稿交接 + 人工三关确认 B 站笔记发布」打通在同一个 MIT 专业桌面工作台里的**全链路直接竞品仍极稀缺**——现有竞品普遍割裂在「切片工厂」「视频笔记」「字幕翻译」「NLE 剪辑」四个孤岛中。

核心建议：不与 AutoClip 或剪映正面拼“爆款花字动效模板”和“纯短视频切片工厂”，而应锚定 **「长视频深度知识加工 + 专业级时间轴/NLE 交接（优先达芬奇 OTIO 与双屏 Dockview 工作台）+ B 站人机协同闭环」**；若计划对外开源分发，需优先补齐**开箱即用一体包**与 **MCP Server 入口**，并立即处理**剪映 6.0+ 草稿加密**对本仓 `core/nle.py` 5.9.0 模板的兼容性风险。

## 非显而易见的发现

- **GitHub 本地桌面 AI 切片已是红海，AutoClip 与 HotClip 迭代极快**：如果仍按 2024 年认知以为开源切片只是命令行或简陋 Gradio 页面（如 `FunClip`），会严重低估当前桌面竞品的完成度。`zhouxiaoka/autoclip`（19,612 Stars，MIT，Tauri + React + FastAPI，2026-12-01 发布 `v1.6.5`）已内置 Python/FFmpeg 安装包、OBS WebSocket 下播接管、36 款热更新动效模板、AI 风格克隆、B 站/Upload-Post 直发及 `uvx autoclip-mcp`（[AutoClip](https://github.com/zhouxiaoka/autoclip)，2026-12）；`xixihhhh/hotclip`（532 Stars，AGPL-3.0，Electron + Vite + TS，2026-11-30 更新）支持 B 站录播姬 `.xml`/抖音 `.jsonl` 弹幕热度与 SC 加权、本地多模态证据索引、120+ 违禁词本地 lint、剪映草稿/EDL 导出与播放数据 CSV 反哺选段（[HotClip](https://github.com/xixihhhh/hotclip)，2026-11）。但从 AutoClip 实时 Issue 看，其定位偏“一键出片黑盒”，直到 2026-12-01 才刚开 `#761` 讨论“在源时间轴上审阅草稿场景与切片”，且大量用户反馈 LLM 连通与分析失败（`#755`/`#757`/`#760`，[AutoClip Issues](https://github.com/zhouxiaoka/autoclip/issues)，2026-12）。
- **剪映专业版 SVIP 涨价制造了外溢需求，但剪映 6.0+ 草稿加密反过来威胁第三方草稿交接**：国内版剪映将自动识别字幕与桌面端高级权限逐步划入 SVIP（连续包月约 ¥59/月、年卡约 ¥599/年，高阶 AI 另算积分），倒逼创作者寻找本地免费/BYOK 字幕与粗剪工具。但直接命中本仓代码的硬风险在于：实读本仓 [`video_workbench/core/nle.py`](../../video_workbench/core/nle.py#L5-L10) 可见，当前剪映草稿骨架剥离自 **剪映 5.9.0（`draft_content.json`，draft version 360000）**；而剪映中国大陆版自 **6.0.0 起对 `draft_content.json` 实施加密**（国际版 CapCut 未实施同类强加密），部分高版本文件名还演进为 `draft_info.json`，主流开源库 `pyJianYingDraft` 因合规与维护成本拒绝内置破解解密器，社区被迫降级固定 5.9.x 或改用 CapCut（[pyJianYingDraft Issues #189/#194/#198](https://github.com/GuanYixuan/pyJianYingDraft/issues)，2026-06–2026-09）。
- **海外云端 AI 切片 SaaS 普遍存在「源时长计费」口径陷阱，这是本地 BYOK 工作台的天然卖点**：OpusClip 与 Vizard 等海外头部采用 `1 credit = 1 分钟上传源视频时长`（而非成片时长）。OpusClip Starter $15/月仅含 150 分钟、Pro $29/月（年付折合 $14.50/月）含 300 分钟，免费档 60 分钟带水印且仅保留 3 天（[OpusClip](https://www.opus.pro/) / [Vizard](https://vizard.ai/)，2025–2026）。处理一期 2 小时播客或 B 站长录播一次就消耗 120 额度，且未发布素材必须上传云端。
- **本地开源视频工具的真正流失点在「环境部署」，头部全在补「一体打包 / Open-Core / MCP」**：`BiliNote`（7,858 Stars，MIT）在 README 顶部直接用「免安装、免代理、免下模型」引流至云端 `bilinote.app` 并售卖微信 1v1 远程搭建服务（[BiliNote](https://github.com/JefferyHcool/BiliNote)，2026-09）；`AutoClip` 用 Tauri 打包内置 Python/FFmpeg 消除环境摩擦并靠 API 厂商赞助变现；`OpenShorts`（10,132 Stars，MIT）走 Docker 免费自托管 + $12/月 GPU 云端版 + MCP Server（[OpenShorts](https://github.com/mutonby/openshorts)，2026-12）。

## 核心对比与一手证据

### 1. GitHub 开源竞品矩阵（2026-12-01 GitHub API 一手实测）

| 项目 | Stars / 最近推送 / 协议 | 形态与技术栈 | 与 WB 重叠环节 | 核心优势 | 相对 WB 的缺口 / 差异 |
| --- | --- | --- | --- | --- | --- |
| **AutoClip** ([`zhouxiaoka/autoclip`](https://github.com/zhouxiaoka/autoclip)) | 19,612 / `2026-12-01` (`v1.6.5`) / MIT | Tauri + React + FastAPI（内置 Python/FFmpeg）+ CLI + MCP | 下载、本地 ASR、切片、9:16 竖屏、字幕烧录、封面文案、B 站直发 | 36 款热更新动效模板、AI 风格克隆、OBS 直播接管、开箱即用、MCP | 无多版本总结/合集综述、无 B 站笔记三关发布、无剪映/OTIO NLE 交接、缺源时间轴精修（`#761`）、无视频合并台 |
| **OpenShorts** ([`mutonby/openshorts`](https://github.com/mutonby/openshorts)) | 10,132 / `2026-12-01` / MIT | Python + Docker 自托管 + 云端 $12/月 + MCP | 长切短、9:16 人脸追踪、字幕、配音 | Open-Core 云/本地双形态、Agent MCP/API 友好 | 非 Windows 原生专业桌面壳、非 B 站深度生态、无总结/合并/NLE 交接 |
| **HotClip** ([`xixihhhh/hotclip`](https://github.com/xixihhhh/hotclip)) | 532 / `2026-11-30` / **AGPL-3.0** | Electron + Vite + TS + CLI + MCP | 本地 ASR、逐句纠错、高光切片、9:16、违禁词检查、剪映草稿/EDL | 弹幕热度 + SC 加权、本地多模态索引、播放数据 CSV 反哺选段 | **AGPL-3.0 强传染协议**；偏直播切片，无知识总结/合集综述、无 B 站笔记发布、无视频合并台 |
| **BiliNote** ([`JefferyHcool/BiliNote`](https://github.com/JefferyHcool/BiliNote)) | 7,858 / `2026-09-01` (`v2.4.4`) / MIT | React 19 + FastAPI + Win/Mac 桌面 + 云端 Pro | B 站/YouTube 采集、本地 ASR、多版本 Markdown 总结与截图 | 视频转图文笔记体验成熟、多平台支持、云端免部署 | 止步于笔记：无字幕精修烧录、无切片/竖屏/合并/NLE 交接、无发布闭环 |
| **VideoCaptioner 卡卡字幕助手** ([`WEIFENG2333/VideoCaptioner`](https://github.com/WEIFENG2333/VideoCaptioner)) | 16,672 / `2026-09-12` / **GPL-3.0** | Python + PyQt 桌面 | 本地 ASR、LLM 断句校正、双语翻译、字幕烧录 | 中文桌面字幕体验成熟、轻量专注 | **GPL-3.0**；仅覆盖字幕阶段，无总结/切片/NLE/发布 |
| **SmartSub** ([`buxuku/SmartSub`](https://github.com/buxuku/SmartSub)) | 6,221 / `2026-11-25` / MIT | TypeScript + Electron 桌面 | 本地 Whisper/FunASR、批量翻译、配音烧录 | MIT 跨平台 Electron 桌面、支持声音克隆 | 仅覆盖字幕与配音，无总结/切片/合并/发布 |
| **VideoLingo / pyVideoTrans** ([`Huanshere/VideoLingo`](https://github.com/Huanshere/VideoLingo) / [`jianchang512/pyvideotrans`](https://github.com/jianchang512/pyvideotrans)) | 19,444 (`2026-11-13`, Apache-2.0) / 19,906 (`2026-12-01`, **GPL-3.0**) | Python Web / GUI | 字幕切分、多语翻译、配音搬运 | 外语视频搬运与 AI 配音链路极成熟 | 作业目标是“跨语种搬运配音”，非长视频知识提炼 + 切片 + NLE 交接 |
| **LosslessCut** ([`mifi/lossless-cut`](https://github.com/mifi/lossless-cut)) | 46,575 / `2026-11-25` / **GPL-2.0** | TypeScript + Electron 桌面 | 本地时间轴无损切片、视频合并 | 无损毫秒级剪切/合并行业标杆、极低开销 | 纯工具型，无任何 AI 转录/总结/切片/B 站生态 |
| **FunClip** ([`modelscope/FunClip`](https://github.com/modelscope/FunClip)) | 6,654 / `2026-11-01` / MIT | Python + Gradio Web UI | FunASR 转录、LLM 辅助切片、字幕 | 阿里达摩院 FunASR 中文精度口碑好 | 简陋 Gradio 页面，非桌面工作台，无总结/发布/NLE 交接 |

> **生态基础设施与易混淆相邻项（一手核实，避免误归为直接竞品）**：
> - [`GuanYixuan/pyJianYingDraft`](https://github.com/GuanYixuan/pyJianYingDraft)（5,096 Stars，`2026-10-14`，Apache-2.0）：Python 剪映草稿生成底层库，属于**上游基建**而非竞品。
> - [`biliup/biliup`](https://github.com/biliup/biliup)（5,681 Stars，`2026-11-30`，MIT，Rust）：主打直播自动录制与 B 站/多平台视频投稿搬运，与 WB 的笔记/切片流水线定位不同。
> - [`OpenCut-app/OpenCut`](https://github.com/OpenCut-app/OpenCut)（99,677 Stars，`2026-09-24`，MIT，TypeScript）：开源 CapCut 通用非线性编辑器，不聚焦 AI 长视频拆解流水线。
> - [`harry0703/MoneyPrinterTurbo`](https://github.com/harry0703/MoneyPrinterTurbo)（146,948 Stars，`2026-12-01`，MIT）与 [`linyqh/NarratoAI`](https://github.com/linyqh/NarratoAI)（11,978 Stars，`2026-10-24`，MIT）：属“关键词生成短视频 / 影视自动解说”赛道，与 WB 的“长视频拆解二次生产”不同。

### 2. 国内与海外商业市场竞品矩阵

| 产品 | 区域与形态 | 定价与计费结构 | 核心付费转化点 | 与 WB 的核心边界 |
| --- | --- | --- | --- | --- |
| **MemoAI** (`memo.ac`) | 国内出海 / Win & Mac 本地桌面 | Basic 免费（仅 CPU）；Pro 约 **$25.99/年**；Believer 约 **$49.99 买断**（支持教育优惠） | GPU 加速转写、高质量模型、智能断句与批量处理 | **商业侧最接近 WB 本地桌面理念**，但无 B 站采集/笔记发布、无 AI 切片/9:16 竖屏、无 NLE 工程交接 |
| **BibiGPT** (`bibigpt.co`) | 国内 / Web SaaS + Mac/Win 桌面 + CLI | 免费约 120 分钟；Plus 约 **$19.80/月**（¥141）；Pro 约 **$34.80/月**（¥248）；终身合伙人 **$888**（¥6,300+） | 无限总结、本地大文件转写（6,000 分/月起）、视觉分析、Notion/Obsidian 同步、视频转图文 | 偏知识消费与图文笔记；定价偏高且重云端订阅，无专业时间轴切片/合并/NLE 交接 |
| **剪映专业版** | 国内 / 桌面 + 移动 | 基础免费；SVIP 连续包月约 **¥59/月**、年卡约 **¥599/年** + 高阶 AI 积分 | 智能字幕、桌面端高级特权、4K/抠像/素材库 | 国民级精剪终点（WB 的下游交接对象而非替代）；收费墙制造了外溢需求，但 6.0+ 草稿加密增加衔接阻力 |
| **必剪（B 站官方）** | 国内 / 桌面 + 移动 | 核心剪辑、录屏、语音转字幕长期免费 | B 站免流量一键投稿、ACG 素材与生态绑定 | 对 B 站新手零成本，但无 BYOK 多模型总结/笔记、无自动化 CLI、无达芬奇 OTIO |
| **通义听悟** | 国内 / Web 云端 | 新人 90 天每日免费额度；后付费 ASR **¥0.6/小时** + 大模型功能 **¥0.064+/小时**叠加 | 超低价云端会议/长音视频转写与章节摘要 | 纯云端听记，无视频下载/剪辑/切片/NLE 导出 |
| **闪剪 / 飞影 / 轻抖** | 国内 / SaaS + 移动端/桌面 | 免费带水印或限额；会员 **¥几十–几百/月** + 算力包（**推算区间，未逐档登录购买页核验**） | 数字人克隆、口播快剪、带货矩阵分发与数据分析 | 面向 MCN 与商业带货矩阵，不面向深度内容一人工作台 |
| **OpusClip / Vizard.ai** | 海外 / 云端 SaaS | 免费 60 分钟/月带水印（3 天留存）；付费 **$15–$39/月**（年付低至 **$14.50/月**，按源视频分钟扣 150–600 额度） | 去水印、高清导出、AI B-roll、多平台定时发布 | 云端上传、无 B 站生态、长视频源时长计费极烧额度 |
| **Descript** | 海外 / 混合桌面 + 云端 | Hobbyist **$24/月**（年付 $16，10h）；Creator **$35/月**（年付 $24，30h）；Business **$65/月**（40h） | 文本式删词剪辑、多轨播客编辑、AI Underlord | 英文体验标杆，但持续月费高、无 B 站生态与国内本地化 |
| **Eddie AI / Gling.ai** | 海外 / AI 粗剪助手 | Eddie AI 按量充值包 **$10–$350**（不过期）+ MCP；Gling Plus **$20/月**（年付 $10，10h） | **AI 自动粗剪并直出 Premiere / DaVinci / FCP XML 工程** | **直接验证了 WB「AI 粗剪 → 交接专业 NLE」的产品路线**；但偏英文口播访谈，无知识总结与国内生态 |

## 生产级约束、口径风险与边界

- **工程与生态硬约束**：
  1. **剪映 6.0+ 草稿加密（高危）**：本仓 `video_workbench/core/nle.py` 基于剪映 5.9.0 剥离模板。若用户本机使用 6.x+ 大陆版剪映，草稿打开或二次修改存在兼容性断崖。WB 必须将「达芬奇 OTIO + 降级包」摆在一等交付位置，并在剪映导出 UI 明确提示版本边界（5.9.x 或 CapCut 国际版）。
  2. **B 站写接口风控红线**：B 站对评论、专栏、笔记写操作强化了 WBI 签名、`bili_ticket`、TLS 指纹与频率风控，高频全自动发帖极易触发仅自己可见（shadowban）或小黑屋。WB 在 `README-VideoWorkbench.md` 坚持的「AI 产物一律草稿、三关人工确认、账号级 60 秒节奏」正是多数切片竞品不敢深碰 B 站笔记发布时 WB 最稳妥的护城河。
  3. **冷启动安装门槛与代理转码约束**：WB 当前「不夹带 FFmpeg 与语音模型」（靠体检引导与 `hf-mirror.com` 下载），冷启动摩擦高于 AutoClip 的一体安装包；且 `decisions-desktop-pro-redesign.md` 选定的 Electron 开源 Chromium 架构依赖自动 H.264 Proxy 处理 HEVC/AV1 硬解，需严格控制大录播场景下的代理磁盘占用与转码时长。
  4. **MCP / Agent 化分发门槛**：2026 年主流开源工具（AutoClip、OpenShorts、HotClip、BibiGPT Desktop）及商业粗剪工具（Eddie AI）均已将 **MCP Server / CLI Skill** 作为标配分发入口。WB 已有 `--json` CLI（`video_workbench/cli.py`）与 131 条 RPC，补一层薄 MCP 封装的边际成本很低，收益显著。
- **口径与反事实提示**：
  - **Stars ≠ 真实留存**：`MoneyPrinterTurbo`（146.9k）与 `OpenCut`（99.7k）受“副业/替代剪映”话题传播拉动极大，不能仅凭 Star 数判别真实高频生产力留存，需结合 Release 节奏与 Issue 故障分布交叉评估。
  - **协议红线（MIT 守卫）**：`HotClip`（AGPL-3.0）、`VideoCaptioner`/`pyVideoTrans`（GPL-3.0）、`LosslessCut`（GPL-2.0）均为传染性协议——严禁在 MIT 协议的 VideoWorkbench 中借鉴粘贴其代码或引入其包依赖（与 `decisions-desktop-pro-redesign.md` D2 一致）。
  - **定价口径已拆净**：商业 SaaS 的 `$14.50/月`、`$16/月` 均为年付折算价，且多数按「源视频上传分钟数」而非「成片时长」扣费，不可与按次免费本地运行混比。

## 未查清缺口与置信度

- **高置信（一手已核实）**：全部 15+ 个 GitHub 仓库的实时 Stars、最近提交日期、Release、开源协议、README 能力范围与近期 Issues（2026-12-01 GitHub API）；本仓 `README-VideoWorkbench.md`、`docs/decisions-desktop-pro-redesign.md`、`video_workbench/core/nle.py` 实现现状；MemoAI、BibiGPT、OpusClip、Vizard、Descript、Eddie AI、Gling、通义听悟、剪映 SVIP 公开定价与扣费口径。
- **中/低置信（推算或间接证据）**：闪剪 / 飞影 / 轻抖的精确分档价格（多端内购与促销浮动，未登录购买页逐档实测）；剪映 6.x–10.x 最新各小版本对「纯从头生成明文 `draft_content.json`」的逐版通过率。
- **未查清缺口**：
  1. **本机新版剪映实测**：未在装有大陆版剪映 6.x+ / 最新版的机器上实测 `core/nle.py` 生成的 5.9.0 骨架草稿能否正常导入与二次编辑。
  2. **同素材端到端跑分**：未对 AutoClip、HotClip、BiliNote 使用同一条 2 小时中文 B 站长视频做准确率、显存占用与崩溃率横向实测（目前仅基于 Issues 与文档核验）。
  3. **WB 对外定位未拍板**：尚未明确 VideoWorkbench 是坚持「个人/极客自用生产力底座」还是「面向大众创作者的公开开源产品」。

## 建议下一步

1. **待拍板的 2 个产品定位取舍**：
   - **定位边界**：继续做「7 阶段全能专业桌面工作台（Electron + Dockview + 达芬奇 OTIO/NLE 交接 + B 站知识总结与笔记发布）」，还是切入「短视频切片工厂」？（若是前者，应集中资源打磨源时间轴、总结与 NLE 交接，不与 AutoClip 卷 36 套花字动效模板）。
   - **分发与生态抓手**：是否基于现有 `--json` CLI 暴露轻量 **MCP Server**（对齐 2026 开源视频工具获客入口），以及是否在本机做一次新版剪映草稿导入实测来决定 `core/nle.py` 的提示文案与优先级。
2. **可直接带入 `oil-plan` 的关键约束**：
   - 严守 MIT 协议红线，绝不引入 GPL/AGPL 竞品源码或依赖；
   - 保持「AI 草稿 + 三关人工确认发布」底线以规避 B 站写接口风控；
   - 将「达芬奇 OTIO + 降级包」作为 NLE 交接的默认高可靠路径，剪映草稿通道显式标注版本前提。
