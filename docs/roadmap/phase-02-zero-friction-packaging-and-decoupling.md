# Phase 2：独立产品化与零摩擦安装（去 `bili-scribe` 耦合 + 一键安装器 + 3 分钟首启）

- 所属阶段：Phase 2 / 5（阻塞 `v1.0.0` 首发）
- 上游总览：[00-overview.md](00-overview.md)
- 前置依赖：Phase 1 完成（NLE 通道、知识导出与外部依赖边界已冻结）

---

## 1. 阶段定位与背景

开源桌面视频工具在 GitHub 上最大的用户流失点不在功能少，而在**装不起来**：`BiliNote`（7.9k Stars）专门在 README 顶部用「免安装、免配代理、免下模型」把本地装不起来的用户导流去付费云端版并卖 1v1 远程搭建；`AutoClip`（19.6k Stars）则通过 Tauri 安装包内置 Python 和 FFmpeg 跑通冷启动。

目前 VideoWorkbench 在 `README-VideoWorkbench.md` 中仍明确写着「**不夹带 FFmpeg、不托管模型**」，且新安装依然把数据库和 B 站凭据写进历史遗留目录 `~/.bili-scribe/`。这对自用开发者很正常，但对开源新用户等于前 3 分钟劝退。Phase 2 的任务就是把工程原型改造成**下载一个安装器就能 3 分钟跑出首条产出的独立桌面软件**。

---

## 2. 前置条件与进入门槛

- Phase 1 已验收合并，确认不再有新增系统级二进制依赖。
- 明确确认本阶段只做 **Windows x64** 生产打包（macOS 留到 Phase 5）。

---

## 3. 本阶段核心交付范围（Concrete Deliverables）

### 3.1 独立产品化与彻底去 `bili-scribe` 耦合
- **涉及模块**：`video_workbench/config.py`、`video_workbench/infra/db.py`、`video_workbench/core/onboard.py`、`video_workbench/core/bili.py`、新壳设置与迁移引导组件。
- **目标动作**：
  - 全新安装默认将配置（`config.yaml` + `workbench.json`）、SQLite 数据库（`wb.db`）、B 站登录态与缓存统一收口到 `~/.video-workbench/`（或 Windows `%LOCALAPPDATA%\VideoWorkbench`），**新用户机器上不再创建或依赖 `~/.bili-scribe/`**。
  - 若启动时探测到历史 `~/.bili-scribe/` 存在：保持只读无破坏迁移/导入引导，老用户无感平滑过渡；继续严守不修改 `bili_scribe/**` 业务代码。

### 3.2 Windows 一键安装器与依赖零摩擦解决
- **涉及模块**：`desktop/package.json`（`electron-builder` NSIS 配置）、PyInstaller Sidecar 打包配置（参考 `video_workbench.spec`）、`scripts/accept_desktop_package.py`、`video_workbench/core/cuda_installer.py` / `onboard.py`。
- **目标动作**：
  - 打通 `Electron 主进程 + React 渲染端 + PyInstaller Python Sidecar` 一体打包，输出标准 Windows 安装包（`.exe`）与绿色便携版（`.zip`），并通过自动化冷启动验收脚本。
  - **解决 FFmpeg 障碍（严守 MIT 协议红线）**：方案 A 为打包内置 **LGPL 构建的 FFmpeg**（约 +40MB，绝不混入 GPL/x264 静态链接库，在 `THIRD_PARTY_NOTICES.md` 规范声明）；方案 B 为首启向导内一键静默下载官方/镜像 LGPL FFmpeg 并做 SHA256 校验落盘，禁止让用户自己去外部网页找安装包。
  - **解决语音模型与下载体验**：首启体检提供清晰档位选择（默认 `large-v3-turbo` 或轻量 `small`/`base` 快速体验档），支持断点续传、国内 `hf-mirror.com` / 国际 HuggingFace 自动探测或一键切换。

### 3.3 3 分钟首启引导与「零 API Key 可体验」闭环
- **涉及模块**：`desktop/` 首次启动向导组件、`video_workbench/infra/llm/`、`video_workbench/core/onboard.py`。
- **目标动作**：
  - 自动探测本机运行中的 `Ollama` / `LM Studio` 端口并一键建卡，让没有云端 API Key 的纯本地隐私用户也能开箱跑通全流程。
  - 内置常见服务商（DeepSeek / OpenAI / Gemini / OpenRouter / 硅基流动等）一键填表模板与「测试连接」精确归因提示。
  - 提供一条内置/一键拉取的 30 秒短演示素材（或免模型快速试跑流），确保新用户安装后 3 分钟内看见真实产出。

### 3.4 纯净机实测与 SmartScreen / 防误报应对
- **涉及模块**：打包产物校验、Release 文档与 `SECURITY.md` / `CODE_SIGNING_POLICY.md`。
- **目标动作**：
  - 在一台**无 Python、无 Node、无全局 FFmpeg、无代理环境变量**的干净 Windows 10/11 虚拟机（或 Windows Sandbox）中实测完整安装、首启体检、下载一条视频、转录、总结、导出 NLE。
  - 梳理并落地未购买商业 EV 代码签名证书前的透明应对方案（SHA256 发布校验、构建可追溯 GitHub Actions、README 明确 SmartScreen 提示说明；若条件允许评估开源签名渠道如 SignPath）。

---

## 4. 与既有决策的冲突点（必须显式拍板）

1. **修订「不夹带 FFmpeg」边界**：`README-VideoWorkbench.md` 原明写「FFmpeg 不随包分发」，对外开源场景下必须修订为「内置 LGPL FFmpeg 或全自动静默校验拉取」。
2. **修订「共用 `~/.bili-scribe/` 数据库」边界**：`README-VideoWorkbench.md` 原写“数据库与 B 站凭据仍在 `~/.bili-scribe/`”，面向外部全新用户必须切换为独立 `~/.video-workbench/` 目录，老用户仅保留兼容导入路径。
3. **打包态 Sidecar 与旧 `pywebview` 入口取舍**：需拍板开源安装器里是否彻底移除 `pywebview` 及其依赖以瘦身安装包体积，还是保留 CLI 与 Sidecar 即可。

---

## 5. 新对话必聊的 `grill` 决策问题清单

1. **FFmpeg 分发路线**：采用「随安装器内置 LGPL FFmpeg（体积增加 ~40MB，换取真·离线开箱即用）」还是「安装器轻量化 + 首次启动应用内一键静默下载校验」？如何严格审核 FFmpeg 构建的 LGPL-only 编译选项以防污染 MIT？
2. **数据库与配置独立方案**：全新用户统一启用独立 `wb.db` 后，原有 `bili_scribe` 相关表结构在初始化时是精简复用还是由 `video_workbench/infra/db.py` 自建完整 schema？对老用户迁移是否做成一次性的导入向导？
3. **安装包瘦身与 Python Sidecar 体积控制**：`faster-whisper` / `ctranslate2` / `opencv` / `torch`（如有）打包后安装器会有多大（是否会飙到 500MB–2GB）？CUDA 运行库（cuBLAS）继续按 `cuda_installer.py` 按需下发，还是做 CPU 基础包 + GPU 增量包？
4. **旧 `pywebview` 入口命运**：在打包分发版中是否移除 `pywebview` 依赖和 `video_workbench/web/` 以减小打包体积并消除两套前端维护负担？
5. **Windows SmartScreen 风险**：是否先走 GitHub Actions 公开构建 + SignPath（面向开源项目的免费代码签名）申请，还是先用明确透明的文档说明过渡？

---

## 6. 边界与验收标准

### Out of Scope（本阶段不做）
- 不做 macOS `.dmg` 与 Linux `.AppImage`（留到 Phase 5）。
- 不做 MCP Server 与英文 UI 全面翻译（留到 Phase 3）。
- 不借机重构后端大文件拆分（留到 Phase 5）。

### Definition of Done（验收标准）
- [ ] 在一台无 Python / 无 FFmpeg / 无 Node / 无历史 `~/.bili-scribe/` 的纯净 Windows Sandbox 或虚拟机中，仅双击安装包完成安装与首次启动，全过程无需手敲任何终端命令或手动去外部网站下载 exe。
- [ ] 全新安装后用户目录 `~/.bili-scribe/` **不被创建**；所有配置、数据库与缓存均位于独立 VideoWorkbench 数据目录。
- [ ] 新用户可在 3 分钟内（使用 Ollama 或测试 Key）对一条测试视频完成「导入 → 转录 → 总结 → 导出」闭环，且 `python -m video_workbench.desktop --check` 与前端打包端行为一致。
- [ ] 完整排查第三方依赖与内置二进制协议清单，确认无 GPL/AGPL 传染风险并更新 `THIRD_PARTY_NOTICES.md`。

---

## 7. 新对话开场提示词（直接复制使用）

```text
我已完成 VideoWorkbench 的 Electron 新壳及 Phase 1，现在准备启动开源增长路线图的 Phase 2（独立产品化、去 bili-scribe 耦合与 Windows 零摩擦一键安装器）。

请你先只读阅读以下资料建立上下文（先不要修改任何代码）：
1. docs/roadmap/00-overview.md
2. docs/roadmap/phase-02-zero-friction-packaging-and-decoupling.md
3. README-VideoWorkbench.md、video_workbench.spec、desktop/package.json
4. video_workbench/config.py、video_workbench/infra/db.py、video_workbench/core/onboard.py、video_workbench/core/cuda_installer.py

读完后严格按照 `grill` 技能（C:\Users\b1596\.gemini\config\plugins\dsh-utility-skills\skills\grill\SKILL.md）与我逐项拍板 FFmpeg 合规策略、独立数据目录初始化、Sidecar 体积控制与旧壳清理边界，再制定实施计划。
```
