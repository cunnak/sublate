# Phase 5：`v1.0.0` 市场验证后的第二增长曲线（macOS 移植 + 多信号选段 + 社区可持续）

- 所属阶段：Phase 5 / 5（`v1.1+` / `v1.2+`，**非阻塞，必须由 `v1.0.0` 真实市场信号触发**）
- 上游总览：[00-overview.md](00-overview.md)
- 前置依赖：`v1.0.0` 已发布且产生真实外部用户留存与明确诉求（例如大量 macOS 用户求 `.dmg`、社区 PR 呼声等）

---

## 1. 阶段定位与背景

Phase 5 刻意放在 `v1.0.0` 发布并跑出真实反馈之后，防止在没有市场验证前过早陷入高维护成本工程。

一旦 Windows 版通过首发验证证明「长视频知识拆解 + NLE 交接」需求真实存在，阻挡项目从几千 Star 迈向更大开源体量的天花板将来自三处：
1. **macOS Apple Silicon 用户群缺失**：大量专业剪辑师（Final Cut Pro / DaVinci Resolve）、播客主和海外开发者使用 Mac，M 系列芯片跑本地 Whisper/LLM 体验极佳；
2. **纯文本/单帧高光选段上限**：面对游戏录播、直播切片或长访谈，竞品 `HotClip` 已用 B 站/抖音弹幕密度与 SC 加权找高能段，纯靠字幕给 LLM 猜切点存在天花板；
3. **代码结构对外部贡献者不友好**：目前后端存在 `task_modes.py`（~129KB）、`summarizer.py`（~73KB）、`reframe.py`（~56KB）等超大单文件，极高门槛会劝退社区 PR。

---

## 2. 前置条件与进入门槛（必须满足才启动）

- `v1.0.0` 已稳定运行并迭代过修复版（如 `v1.0.x`）。
- 收到明确可观测的真实社区需求信号（例如 GitHub Issues 中 macOS 诉求、高光选段准确率反馈、外部贡献者意愿），而非闭门臆测。

---

## 3. 本阶段核心交付范围（Concrete Deliverables）

### 3.1 macOS Apple Silicon 原生支持（`.dmg` + `mlx-whisper` + UDS）
- **涉及模块**：`video_workbench/app/sidecar.py`、`desktop/electron/`（IPC 传输与窗口外壳适配）、`video_workbench/core/transcriber.py`、`desktop/package.json`（macOS 构建与公证配置）。
- **目标动作**：
  - **IPC 跨平台抽象**：将当前 Windows Named Pipe（`\\.\pipe\wb-rpc-...`）抽象为传输适配器——Windows 走 Named Pipe，macOS/Linux 走 POSIX Unix Domain Socket（UDS），继续严守零 TCP 端口红线。
  - **Apple Silicon 算力释放**：在 `transcriber.py` 中增加 `mlx-whisper` 后端分支，充分利用 Mac 统一内存实现极速本地转写。
  - **窗口与打包**：Electron 适配 macOS `hiddenInset` 交通灯标题栏与菜单习惯，产出 Universal / `arm64` `.dmg` 安装包。

### 3.2 多信号高光选段引擎（弹幕热度 + YouTube Heatmap + 声学峰值）
- **涉及模块**：`video_workbench/core/clipper.py`、`video_workbench/core/clip_refine.py`、`video_workbench/core/waveform.py`、下载解析辅助模块。
- **目标动作**：
  - **中文生态信号**：解析 B 站弹幕（`cid` 弹幕 XML 或录播姬 `.xml`），计算滑动时间窗弹幕密度、关键词爆发与高能曲线，作为先验时间戳证据注入切片候选打分。
  - **国际生态信号**：抓取并对齐 YouTube 视频公开的 *Most Replayed* Heatmap 曲线，结合 `waveform.py` 音频能量突增点，联合辅助 LLM 选段与边界对齐，大幅降低长视频盲选误差。

### 3.3 后端大文件拆解与开源可持续机制
- **涉及模块**：`video_workbench/core/task_modes.py`、`video_workbench/core/summarizer.py`、`video_workbench/core/reframe.py`（严格保证外部接口与 131 条 RPC 零破坏）。
- **目标动作**：
  - 按领域边界将超大单文件拆解为职责清晰的子模块，配合 Ruff / Pytest 门禁与清晰的模块级贡献指南，让外部开发者能顺畅提交新平台解析器、新 NLE 导出格式或新 ASR 引擎 PR。
  - **商业/维护可持续探索（严守 MIT 承诺）**：参考 `AutoClip` 的做法——核心软件永远 MIT 免费零订阅，可探索在设置页/文档提供透明、不干扰体验的模型 API 厂商赞助位，或为重度团队提供可选自托管/企业定制支持，确保作者有长期维护动力。

---

## 4. 与既有决策的冲突点（必须显式拍板）

1. **跨平台维护边界**：`decisions-desktop-pro-redesign.md` 全套围绕 Win11 `titleBarOverlay` / `Mica` / `Win32 Job Object` 拍板；开启 macOS 必须明确区分「Win11 专属系统增强」与「跨平台核心层」，禁止用条件分支把 `desktop/electron/` 写成一团乱麻。
2. **大文件重构风险**：拆解 `task_modes.py` / `summarizer.py` 必须守住 `video_workbench/core/summary/summarizer.py` 等字节锁定文件的隔离界限，不可误改上游 vendored 核心。

---

## 5. 新对话必聊的 `grill` 决策问题清单

1. **macOS 与 Linux 取舍**：第二平台是只做 **macOS Apple Silicon（`arm64`）**，还是顺带出 Linux `.AppImage`？有没有真实 macOS 硬件与 Apple Developer 账号做 `.dmg` 签名公证（否则 Gatekeeper 会拦死普通用户）？
2. **多信号选段优先顺序**：根据 `v1.0` 用户的实际构成，先做 **B 站弹幕热度信号** 还是先做 **YouTube Heatmap + 声学峰值**？
3. **重构边界**：`task_modes.py` 等大文件拆分的触发时机与验收方式（确保全量 `tests/wb` 零回归且无循环导入）。
4. **开源商业化底线**：如果项目 Star 与活跃度起来了，你期望的长期回报形式是什么（纯公益简历名片 / GitHub Sponsors & API 生态合作 / 衍生 Open-Core 团队版）？

---

## 6. 边界与验收标准

### Out of Scope（本阶段不做）
- 不为了变现而阉割已开源的 MIT 本地核心功能（绝不搞月底清零积分墙）。
- 不在不具备真实反馈支撑的情况下盲目重构已经稳定运行的模块。

### Definition of Done（验收标准）
- [ ] （若启动 macOS）：在真机 Apple Silicon Mac 上安装 `.dmg`，通过 UDS Sidecar 与 `mlx-whisper` 端到端跑通全链路，零 TCP 端口监听。
- [ ] （若启动多信号选段）：对带弹幕/Heatmap 的 1 小时+ 长视频，构建可复现对照评估集，验证多信号融合后的高光命中率与边界准确度可观测提升。
- [ ] （若启动模块拆解）：`task_modes.py` 等超大文件完成按职责模块化拆分，且全量后端/前端/验收矩阵测试 100% 通过。

---

## 7. 新对话开场提示词（直接复制使用）

```text
VideoWorkbench 的 v1.0.0 已经发布并收集了一批真实社区反馈，现在准备评估并启动 Phase 5（macOS Apple Silicon 移植 / 多信号高光选段 / 后端模块拆解与可持续机制）。

请你先只读阅读以下资料建立上下文（先不要修改任何代码）：
1. docs/roadmap/00-overview.md
2. docs/roadmap/phase-05-post-launch-second-curve.md
3. docs/decisions-desktop-pro-redesign.md
4. video_workbench/app/sidecar.py、video_workbench/core/clipper.py、video_workbench/core/transcriber.py

另外我会同步补充 v1.0.0 发布后的真实用户反馈与 GitHub Issues 数据。请你结合这些真实信号，严格按照 `grill` 技能（C:\Users\b1596\.gemini\config\plugins\dsh-utility-skills\skills\grill\SKILL.md）帮我裁剪本阶段真正值得做的子项并拍板方案。
```
