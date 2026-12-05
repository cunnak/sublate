# 决策档案：开源竞争与增长路线图 · 阶段 2（Phase 2 零摩擦安装与开箱体验）

> 制定日期：2026-12-05  
> 协作模式：`grill` 两轮对齐（Q1–Q7 全部拍板，4 档深挖）+ 代码与打包产物一手实查校准  
> 前置依赖：Phase 0（`9601554`，单文件 `workbench.json` + 独立 `wb.db`/`key.bin` + 强类型 i18n）与 Phase 1（`4c811db`，5 通道 NLE + Obsidian 图文笔记包 + YouTube 一等公民，`rpc_baseline = 148`）均已合入 `main`  
> 关联文档：[roadmap/00-overview.md](roadmap/00-overview.md) · [roadmap/phase-02-zero-friction-packaging-and-decoupling.md](roadmap/phase-02-zero-friction-packaging-and-decoupling.md) · [decisions-oss-roadmap-phase0.md](decisions-oss-roadmap-phase0.md) · [decisions-oss-roadmap-phase1.md](decisions-oss-roadmap-phase1.md) · [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)

---

## D0｜定位校准、前置基线与全仓红线

1. **路线图旧稿范围校准**：
   - [phase-02-zero-friction-packaging-and-decoupling.md](roadmap/phase-02-zero-friction-packaging-and-decoupling.md)（12-01 旧稿）中的 §3.1「去 `bili-scribe` 耦合 / 单文件 `workbench.json` / 独立 `wb.db` & `key.bin` / 只读导入」已提前在 **Phase 0** 完整落地并合入 `main`。
   - Phase 2 实际收口为 4 大交付面：**D1 零 GPL 专用 Sidecar 与打包瘦身**、**D2 内置 LGPL FFmpeg 与软编兜底探测链**、**D3 Electron 3 分钟首启向导 + 零 Key 本地模型闭环 + 内置演示素材**、**D4 双形态发行（NSIS + 便携 ZIP）+ CI 公开构建 + Windows Sandbox 纯净机终验**。
2. **RPC 基线与配置扩展**：
   - 当前 RPC 基线为 **`148`**（`tests/wb/rpc_baseline.txt` + `tests/wb/test_sidecar_pipe.py` 双向锁定）。
   - Phase 2 预计新增 **2 条** RPC（基线 `148 → 150`）：`llm.local.probe`（后端短超时并发探测本机 Ollama / LM Studio）、`app.demo.import`（一键导入内置无版权演示素材为标准项目）；`app.onboard` 采用 additive 扩展，保持向后兼容。
   - 配置新增字段全部落盘于单文件 `~/.video-workbench/workbench.json`：`transcribe.model_mirror`（`"mirror" | "official"`，默认 `"mirror"`）、`download.yt_dlp_path`（默认 `""`）。
3. **既有口径显式升级（Supersedes）**：
   - 修订 `README-VideoWorkbench.md` 中「不随包分发 FFmpeg」的旧口径，升级为「**Windows 发行包内置 LGPL FFmpeg 开箱即用，并支持用户在设置中指向本机 FFmpeg 覆盖**」。
   - 严守全仓红线：保持 **MIT License**（零 GPL/AGPL 二进制随包分发）、零 TCP 端口监听、渲染端 CSP `connect-src 'none'`、严禁修改 `bili_scribe/**` 与 6 份字节锁定提示词 `video_workbench/resources/prompts/*.txt` 及 vendored 锁定文件（`core/summary/{roles,summarizer}.py`、`infra/notecache.py`）。
   - Out of Scope：不做 macOS/Linux 打包（Phase 5）、不做 MCP Server 与全站英文 UI 翻译（Phase 3）、不做后端超大单文件拆分（Phase 5）。

---

## D1｜专用 Sidecar 打包瘦身与 GPL 污染根除（Q2 = 1A + 2A, Q5 = A）

### 1.1 彻底剥离 PyAV（`av` / `av.libs`），根除隐藏 GPL-2.0 二进制（Q5 = A）

- **实查事实**：现役 `desktop/sidecar/_internal/av.libs`（64.1 MB，由 `faster-whisper` 间接依赖带入）中直接包含 **`libx264-165-*.dll`（2.2 MB，GPL-2.0）** 与 **`libx265-*.dll`（12.2 MB，GPL-2.0）**；同时 `video_workbench/workers/asr_worker.py:load_audio()` 实际早已用标准库 `wave` + `numpy` 直接读取 FFmpeg 规整的 16kHz 单声道 WAV，`faster_whisper` 仅在 `faster_whisper/audio.py:15` 有一行顶层 `import av`。
- **结论与理由**：
  - 专用 Electron Sidecar 打包配置显式排除 `av` 及 `av.libs`（立减 **64.1 MB** 未压缩体积，并 100% 根除 PyAV 夹带的 GPL-2.0 DLL）。
  - 在 `asr_worker.py`（及 Sidecar 启动/runtime hook）中：当 `av` 未安装时注入极轻量 `av` import stub 以放行 `from faster_whisper import WhisperModel`（若外部路径意外触发 `av.open`，返回清晰引导错误）；同时将 `load_audio()` 对非 16kHz 标准 WAV 的兜底路径统一改为调用内置 LGPL FFmpeg 转为 16kHz 单声道 PCM 后喂给 `numpy` 数组。
  - 增加**自动化 GPL 二进制扫描门禁**（验收脚本必跑）：扫描打包产物 `win-unpacked/` 与 `sidecar/` 全目录，命中 `*x264*`、`*x265*`、`*gpl*`（不含 `lgpl`）等黑名单二进制立即 FAIL。

### 1.2 新建专用 Electron Sidecar Spec 与无损瘦身（Q2 = 1A + 2A）

- **实查事实**：当前 `desktop/release/win-unpacked` 体积 **846.1 MB**，其中 `desktop/sidecar/VideoWorkbenchSidecar.exe` 与旧 `dist/VideoWorkbench/VideoWorkbench.exe` 逐字节同源（415.9 MB），且 `app.asar` 高达 73.0 MB（含 41.5 MB 冗余 `node_modules` + 14.4 MB 重复打包的 MiSans 字体），Electron `locales/` 占 48.8 MB。仓库内有 40 个 `tests/wb` 与 `scripts/` 文件引用旧 `pywebview` 壳。
- **结论与理由**：
  1. **旧 `pywebview` 壳策略（1A）**：新建独立的 **`video_workbench_sidecar.spec`**（入口直指 sidecar 启动路由，而非旧 `desktop.py` UI 窗口），显式排除 `webview`、`pythonnet`、`clr_loader`、`av` 及 `video_workbench/web/**`；**仓库源码暂保留旧壳与既有测试不动**，守住全量 2623 条 `pytest` 基线，不将 Phase 2 拖入删测重构。
  2. **OpenCV `cv2` 策略（2A）**：经核查 `opencv-python` 内置 `opencv_videoio_ffmpeg500_64.dll` 为 **LGPL** 许可（无 GPL 传染风险）。**保留 `cv2` 进 Sidecar**，保障竖屏切片人脸自动追踪开箱可用（待无损瘦身 + 剔除 `av.libs` 后复测 NSIS 最终体积，以目标区间 ≤ 320 MB 为监控线）。
  3. **Electron `app.asar` 与运行时无损瘦身**：
     - 修正 `desktop/electron-builder.yml`：移除 `app.asar` 中已由 Vite 打包进 `dist/` 的前端依赖 `node_modules`（确认主进程零第三方运行时依赖，仅用 Node 内置模块 + `electron`），立减 **41.5 MB**；
     - 消除 `assets/fonts/**` 与 `dist/assets/*.woff2` 的 MiSans 字体双重打包（仅保留 Vite 产物 + 字体许可文本），立减 **14.4 MB**；
     - 配置 `electronLanguages: ["zh-CN", "en-US"]`（或打包后钩子裁剪 `locales/` 仅留 `zh-CN.pak` / `en-US.pak`），立减 **~45 MB**；
     - 新增一键构建脚本（如 `scripts/build_desktop_release.py`），自动化串联「构建专用 Sidecar → 同步至 `desktop/sidecar/` → 准备 LGPL FFmpeg → `electron-builder` 输出 NSIS + 便携 ZIP → 生成 `SHA256SUMS.txt`」。

---

## D2｜内置 LGPL FFmpeg 与软编兜底探测链（Q1 = A）

- **实查事实**：全仓 [resources.py](file:///c:/Users/b1596/Desktop/videoworkbench（dsh）/repo/video_workbench/infra/resources.py) 与 [ffmpeg.py](file:///c:/Users/b1596/Desktop/videoworkbench（dsh）/repo/video_workbench/infra/ffmpeg.py) 当前硬编码 `SOFTWARE_ENCODER = "libx264"`，但纯 LGPL 构建的 FFmpeg 不含 `libx264`（`x264` 为 GPL-2.0）。
- **结论与理由**：
  1. **分发方式（Q1 = A）**：随安装包内置官方 **LGPL-only Windows x64 构建**（`ffmpeg.exe` + `ffprobe.exe` 放至 `resources/ffmpeg/bin/`，Electron 主进程启动 Sidecar 时注入环境变量 `WB_BUNDLED_FFMPEG_DIR`），实现真·断网/弱网开箱即用。
  2. **二进制解析优先级（单一真源 `infra/ffmpeg.py:find_binary`）**：
     - ① 用户显式配置的 `storage.ffmpeg_dir`（存在有效 `ffmpeg.exe` + `ffprobe.exe` 时优先，允许高级用户挂载本机完整 FFmpeg）；
     - ② 打包内置 `WB_BUNDLED_FFMPEG_DIR`（`resources/ffmpeg/bin`）；
     - ③ 系统 `PATH`（`shutil.which`）。
  3. **软编兜底探测链改造（消除 `libx264` 死硬依赖）**：
     - 保持硬件编码器优先：`h264_nvenc` → `h264_amf` → `h264_qsv`；
     - 软件/系统 H.264 兜底改为**实测探测链**：若当前所用 FFmpeg 可用 `libx264`（如用户本机配置了外部 FFmpeg）优先使用 `libx264`；否则依次实测 LGPL 合法编码器（Windows 原生 Media Foundation **`h264_mf`** → **`libopenh264`** → **`mpeg4`**），在 `resources.py:encoder_video_args()` 为对应编码器补齐合法参数映射（不向 `h264_mf`/`libopenh264`/`mpeg4` 传非法 `-crf`/`-preset` 参数），确保「无独显机器」和「一键降级软编」在纯 LGPL FFmpeg 下 100% 不报错。
     - **实施前置探针门禁（S1 首步必做）**：下载锁定版本的 BtbN `win64-lgpl` 构建（记录精确版本号、构建 URL 与 SHA256），在真实二进制上实测验证：`ffmpeg -version` 确认为 `--enable-lgpl` 且**不含 `--enable-gpl` / `--enable-libx264` / `--enable-libx265`**、软编兜底可正常转码导出 MP4、且 `subtitles=` / `ass=` 烧字幕滤镜（`libass`）可用。
  4. **协议声明**：在 `THIRD_PARTY_NOTICES.md` 与「设置 → 关于」规范声明内置 FFmpeg 的 LGPL-2.1+ 许可、构建来源、版本及对应源码获取地址。

---

## D3｜Electron 3 分钟首启向导、零 Key 本地模型与演示闭环（Q3 = A, Q6 = 1A + 2A, Q7 = 2A）

### 3.1 Electron 新壳首次启动向导（Onboarding Wizard）

- **现状缺口**：`desktop/src/` 当前未接入首启向导 UI；后端 `onboard.py` 第一项仍检测旧壳 `webview2`。
- **结论与理由**：
  - 扩展 `app.onboard` 支持运行态区分（Electron 壳下不再将 `webview2` 计为阻塞项，保留旧壳调用兼容），新增返回内置 FFmpeg 就绪态、当前 `model_mirror`、内置演示素材可用状态。
  - Electron 新壳落地首启向导（首次启动 `onboarded === false` 自动弹出，支持随时从设置/顶部菜单重新打开，允许用户“先跳过进入工作台”）：
    1. **环境就绪（FFmpeg）**：自动显示内置 LGPL FFmpeg 已就绪（绿色勾），无须用户手动配置；提供高级折叠项可改指本机 FFmpeg 目录。
    2. **语音模型（ASR）**：**默认预选 `large-v3-turbo`（~1.6 GB）**，同屏并列提供 **`small`（~484 MB，快速体验）** 与 `base` 一键切换，直接触发 `transcribe.model.download` 显示实时下载进度与取消按钮；同屏提供 **下载源切换**（国内 `hf-mirror.com` 默认 / 国际官方 `huggingface.co`，持久化到 `transcribe.model_mirror`）。
    3. **GPU 加速（CUDA）**：检测到 NVIDIA 显卡且缺运行库时展示「一键安装 CUDA（~500–700 MB）」与「跳过，先用限线程 CPU」（复用既有 `transcribe.cuda.install`）；无 N 卡自动标绿跳过。
    4. **大模型配置（零 API Key 可体验）**：
       - **本机零 Key 自动探测**：调用新增 RPC **`llm.local.probe`**（后端并发短超时 ≤ 0.8s，走 `llm.py:_is_local_url` 绕开代理，绝不违反渲染端 `connect-src 'none'`），自动探测本机运行中的 **Ollama（`127.0.0.1:11434`）** 与 **LM Studio（`127.0.0.1:1234`）** 及已拉取模型，支持「一键建卡并启用」；
       - **常见服务商一键模板**：内置 DeepSeek / OpenAI / Gemini（OpenAI 兼容端点）/ OpenRouter / 硅基流动等预设，点选自动填好 `base_url`、`protocol` 与推荐模型，用户只需粘贴 API Key；
       - **测试连接精确归因**：接入既有 `llm.test` 与 `llm.models`，在向导和设置页模型 Tab 同步落地「测试连接」按钮与清晰错误归因（401 Key 错 / 404 模型名错 / 超时或代理问题）。
    5. **内置 15–20 秒演示素材一键试跑（Q6 = 1A）**：
       - 随包内置一条原创/程序合成的无版权（MIT/CC0）15–20 秒清晰人声演示短片（体积 **< 1.5 MB**，含清晰中英文播报语音与带文字画面，置于 `resources/demo/demo_intro.mp4`）；
       - 首启完成页（及素材库空态）提供「一键导入演示素材」按钮（调用新增 RPC **`app.demo.import`**），即使完全离线也能 3 分钟内跑通「导入 → 转录 → 总结（Ollama / 云端 Key / 规则兜底）→ 导出 Obsidian 笔记或 NLE 时间轴」。

### 3.2 设置页同步增强（Q7 = 2A）

- **设置 → 模型 Tab**：与首启向导共用同一套厂商预设、本机 Ollama/LM Studio 一键探测建卡、「测试连接」与「拉取模型列表」组件，并补充 ASR 模型管理与 `hf-mirror` / 官方源切换控件。
- **设置 → 下载与网络 Tab（Q7 = 2A）**：新增可选外部 **`yt-dlp` 路径覆盖**（`download.yt_dlp_path`，通过 `fs.pick({ kind: "file" })` 选择，留空默认使用 Sidecar 内置 `yt-dlp`），对标既有 `bbdown_path` 设计，规避站方改版导致打包版锁死。

---

## D4｜发行产物体态、NSIS 护栏、CI 公开构建与纯净机终验（Q4 = 1A, Q7 = 1A）

### 4.1 双形态产出与 NSIS 安装/卸载护栏

- **产出形态**：同时生成 **NSIS 标准安装器（`VideoWorkbench-Setup-<ver>-win-x64.exe`）** 与 **绿色便携压缩包（`VideoWorkbench-<ver>-win-x64-portable.zip`）**，同批产出 `SHA256SUMS.txt`。
- **NSIS 生产护栏**（完善 `desktop/electron-builder.yml`）：
  - `oneClick: false`、`allowToChangeInstallationDirectory: true`、`createDesktopShortcut: true`、`createStartMenuShortcut: true`；
  - 覆盖升级保护：检测正在运行的 `VideoWorkbench.exe` / `VideoWorkbenchSidecar.exe`，避免静默覆盖报文件锁错误；
  - 卸载数据安全：`deleteAppDataOnUninstall: false`，卸载程序**绝不静默删除** `~/.video-workbench/` 下的配置、数据库与 1.6 GB 语音模型。

### 4.2 开源合规、SmartScreen 应对与 GitHub Actions CI（Q4 = 1A）

- **第三方合规文件**：更新 `THIRD_PARTY_NOTICES.md`，完整登记字体（Geist OFL-1.1 / MiSans）、前端 JS（MIT/ISC）、Python Sidecar 核心依赖（`faster-whisper` MIT / `ctranslate2` MIT / `onnxruntime` MIT / `opencv-python` MIT+LGPL / `yt-dlp` Unlicense）与内置 LGPL FFmpeg。
- **安全与 SmartScreen 透明说明**：仓库根新增 `SECURITY.md`（漏洞披露渠道、零遥测与本地优先声明、SHA256 校验方法、Windows SmartScreen 首次运行提示说明及可追溯构建说明）。
- **GitHub Actions Windows 公开构建 workflow**：新增 `.github/workflows/build-windows.yml`（支持手动 `workflow_dispatch` 与 tag 触发），在干净的 `windows-latest` runner 上执行：拉取锁定 SHA256 的 LGPL FFmpeg → 打包专用 Sidecar → GPL 二进制零命中检查 → `electron-builder` 产出 NSIS + 便携 ZIP + `SHA256SUMS.txt` → 跑无 Python/FFmpeg 隔离打包态探针验收并上传 Release Artifact（同步为后续申请 SignPath 免费开源代码签名积累公开可追溯构建记录）。

### 4.3 纯净机终验（Q7 = 1A）

- **双保险纯净机实测**：
  1. **本机 Win11 专业版 Windows Sandbox 真机实测**：开启 Windows Sandbox（天然无 Python、无 Node、无全局 FFmpeg、无 `~/.bili-scribe/`），将构建产物拷入沙盒，双击 NSIS 安装器完成安装、首次启动向导（验证内置 FFmpeg 自动就绪、Ollama/测试 Key 或规则兜底）、一键导入内置演示素材跑通「导入 → 转录 → 总结 → 导出」、确认 `%USERPROFILE%\.bili-scribe\` 未被创建。
  2. **自动化打包验收门禁**：升级 `scripts/accept_desktop_package.py`，纳入专用 Sidecar 检查、LGPL FFmpeg 合规与编码探针、零 GPL 二进制扫描、隔离 HOME 不创建 `~/.bili-scribe/` 断言、以及 `app.onboard` / `llm.local.probe` / `app.demo.import` 打包态真 RPC 往返。

---

## D5｜阶段 2 验收门禁（Definition of Done）

进入 Phase 3 前必须全部实测绿灯：

1. **合规与零 GPL 门禁**：打包产物 `win-unpacked/`、`sidecar/`、`ffmpeg/` 全量扫描 0 命中 GPL 二进制（`libx264`、`libx265` 等）；`THIRD_PARTY_NOTICES.md` 与 `SECURITY.md` 齐备；内置 FFmpeg 实测确认 `--enable-lgpl` 无 `--enable-gpl`，且无独显软编兜底 + 烧字幕滤镜实测通过。
2. **体积与双形态产物**：产出可运行的 NSIS `.exe`、绿色便携 `.zip` 与 `SHA256SUMS.txt`；`app.asar` 冗余 `node_modules`/重复字体、`locales/`、`av.libs` 及旧 `webview` 均已剥离并记录瘦身前后体积对比实测读数。
3. **3 分钟首启闭环**：Electron 新壳首启向导 + 设置页模型/下载增强全部通过真实 Electron E2E（含内置 FFmpeg 就绪、ASR 模型档位与 `hf-mirror`/官方源切换、`llm.local.probe` 探测 Ollama/LM Studio、厂商预设 + `llm.test` 归因、`app.demo.import` 演示素材导入、`yt_dlp_path` 覆盖保存）。
4. **纯净机实测**：在无 Python / 无 Node / 无全局 FFmpeg / 无 `~/.bili-scribe/` 的 Windows Sandbox 中，双击 NSIS 安装器完成安装并 3 分钟内跑通演示素材「导入 → 转录 → 总结 → 导出」，实证 `~/.bili-scribe/` 未被创建。
5. **全仓工程回归与 CI 门禁**：
   - `.venv/Scripts/python.exe -m pytest tests/wb -q` 全绿（`rpc_baseline.txt = 150` 双向校验通过）；
   - `ruff check .` / `ruff format --check --diff .` 不高于既有基线；
   - `desktop/` 下 `npm run typecheck`、`scripts/check_colors.py`、`scan_preburial.py`（`PREBURIAL_VIOLATIONS=0 PASS`）、`npm run smoke`（`smokeConfigIsolated === true`）全绿；
   - `scripts/accept_desktop_package.py` 全绿；
   - GitHub Actions `.github/workflows/build-windows.yml` 语法与关键构建步骤可复现；
   - 不可变资产（`bili_scribe/**`、6 份提示词 txt、vendored 锁定文件）`git diff` 零变动。
