# VideoWorkbench 专业桌面工作台重塑 · `ds` 多智能体团队工程任务书

> 版本：v1.0（2026-11-30 · 双轨平滑迁移版）
> 权威决策依据：[docs/decisions-desktop-pro-redesign.md](decisions-desktop-pro-redesign.md)（D0–D10，已全部拍板）
> 仓库规范依据：[AGENTS.md](../AGENTS.md) · [DESIGN.md](../DESIGN.md)
> 适用范围：新建桌面端 `repo/desktop/`（Electron + React + TypeScript + Vite + Dockview + Radix UI）与 `repo/video_workbench/` 增量后端接口；**`M0–M5` 期间严禁破坏既有 `pywebview` 入口与 `tests/wb` 全量回归**。

---

## 执行环境硬口径（开工必设）

1. **Python 与 ruff 解释器**：`repo/` 下无 `.venv`，全仓库统一使用：
   - Python：`C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe`
   - Ruff：`C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\ruff.exe`
   - 工作目录一律为 `repo/`（确保 `import video_workbench` 命中本仓库）。
2. **Git / 编码 / 代理环境变量**（Windows PowerShell）：
   ```powershell
   $env:PYTHONIOENCODING = "utf-8"
   $env:PATH = "C:\Program Files\Git\cmd;$env:PATH"
   $env:HTTP_PROXY = "http://127.0.0.1:7897"
   $env:HTTPS_PROXY = "http://127.0.0.1:7897"
   ```
3. **Node / Electron 工具链**：桌面端工程位于 `repo/desktop/`，使用系统 `node` / `npm`。所有 Electron/Chromium 渲染端构建**纯本地打包**，严禁运行时请求任何外部 CDN。
4. **Windows 长路径与防误删**：本仓库工作区绝对禁止清理 `C:\Users\b1596\.dsh\`。

---

## 第一章｜需求追溯矩阵、改动围栏与仓库红线

### 1.1 全量需求追溯矩阵（21 项 100% 闭环映射）

| 编号 | 来源 | 需求 / 痛点描述 | 所属里程碑 | 核心模块与落点 |
|---|---|---|---|---|
| U-01 | 用户 #1 | 任务中心等次级菜单切 Tab 尺寸不统一；升级为活的、可拖动/缩放/停靠/弹窗 | `M3` | `Dockview` 浮动面板容器（最小 `560×440`）+ Popout 独立 OS 窗口 |
| U-02 | 用户 #2 | 页面切换、返回、抽屉与弹窗动画生硬 | `M1` | `motion.css`（120–160ms `cubic-bezier(0.16,1,0.3,1)` + 减弱动效兼容） |
| U-03 | 用户 #3 | 任务完成或失败缺少提示音与任务栏/系统弹窗提示 | `M2` | Electron `setProgressBar` + `flashFrame` + Windows Toast + 音频提示 |
| U-04 | 用户 #4 | 轻量总结 `AV / BV` 文字重复且按钮高度不齐（图 3） | `M6` | `SummaryPage` 轻量总结表单统一 `32px` 行高与去重文案 |
| U-05 | 用户 #5 | 工具栏按钮缺乏主次与工作流分组（图 4） | `M1` + `M6` | `Toolbar` 组件主次分级（单区最多 1 个 Primary + More 折叠菜单） |
| U-06 | 用户 #6 | 下拉选项与全站交互缺语义鼠标光标区分（图 5） | `M1` | Radix `Select`/`Combobox` + 全站光标 Token 契约 |
| U-07 | 用户 #7 | 顶栏皮肤切换改为总按钮 + 折叠菜单（图 6） | `M1` | `ThemeMenu` 组件（3+1 皮肤总按钮 + Popover） |
| U-08 | 用户 #8 | Win11 视觉融合（标题栏/菜单/设置/弹窗）vs 生产区高密度零毛玻璃 | `M1` + `M2` | `tokens.css` 双层材质隔离 + `titleBarOverlay` 动态同步 |
| U-09 | 用户 #9 | 全矢量像素对齐图标 + Per-Monitor DPI v2 + 副屏全屏净画预览 | `M1` + `M2` | `lucide-react` 矢量封装 + Canvas DPR 重绘 + `CleanFeedWindow` |
| U-10 | 用户 #10 | `Ctrl` 键位逻辑 + 强右键 + 资源管理器拖拽 + 3 套快捷键切换 + 多屏布局保存 | `M3` + `M4` | `KeymapEngine` + Radix `ContextMenu` + `webUtils.getPathForFile` + `LayoutStore` |
| U-11 | 用户 #11 | 状态栏轻量进度条 + 时间线缓存色条 | `M5` | `StatusBar` 实时进度/倍率/ETA + `Timeline` 顶部 `4px` 缓存色条 |
| U-12 | 用户 #12 | 可视化历史栈 + 增量自动保存崩溃恢复 + 导出队列与硬编软解降级 | `M5` | `CommandHistory` + `session-recovery.json` + `ExportQueue` + `hwenc` 降级 |
| R-01 | 复盘 #1 | DaVinci 式全站统一「当前激活项目上下文」 | `M3` | `ActiveProjectContext` + 顶栏项目胶囊切换器 |
| R-02 | 复盘 #2 | 时间轴多级无极缩放 + 缩略导航条 + `J/K/L` + `I/O` + 时间码直输 | `M5` | `TimelineCanvas` + `Minimap` + `TimecodeInput` |
| R-03 | 复盘 #3 | Scrubby Sliders 数值拖拽调节 + 全局命令面板（`Ctrl+Shift+P`） | `M4` | `ScrubbyNumberInput` + `CommandPalette` |
| R-04 | 复盘 #4 | 防睡眠锁 + 异构硬件实时状态徽章 + 原生资源管理器/长路径闭环 | `M2` + `M5` | `powerSaveBlocker` + `system.hardware.summary` + `fs.reveal` |
| R-05 | 复盘 #5 | 新增演播室中性灰 `studio` 默认皮肤防审片色偏与视觉疲劳 | `M1` | `tokens.css`（`studio` / `ark` / `exhibition`） |
| B-01 | 实测 Bug #1 | 浅色模式下顶部标题栏仍呈纯黑 | `M2` | 主进程 `setTitleBarOverlay` 随主题实时重刷 |
| B-02 | 实测 Bug #2 | 任务中心状态混显英文 `succeeded` | `M6` | 统一中文状态映射表（全站零英文原始枚举） |
| B-03 | 实测 Bug #3 | 100% 完成的字幕任务仍显示「优化中 108/108」 | `M6` | 终态副标题改为「已完成 · 108/108 段」 |
| B-04 | 实测 Bug #4 | 任务中心常驻调试按钮「跑一个演示任务」 | `M6` | 仅在 `--dev` 或显式开启开发者开关时渲染 |

### 1.2 改动范围围栏（Scope Fence）

- **允许新增 / 修改**：
  - `repo/desktop/**`（Electron 主进程、preload、React/TS 前端、字体与图标资源、Vitest/Playwright 测试、打包配置）
  - `repo/video_workbench/desktop.py`（仅新增 `--sidecar-pipe` 入口参数，不破坏既有 `--check`、`--roles`、`--asr-worker`、`--ytdlp` 与默认 `pywebview` 入口）
  - `repo/video_workbench/app/sidecar.py`（新增：Windows Named Pipe JSON-RPC 2.0 服务端与 EventBus 推送桥）
  - `repo/video_workbench/app/service.py`（仅增量注册新 RPC 方法，**既有 131 条 RPC 签名与返回值形状严禁破坏**）
  - `repo/video_workbench/config.py`（仅在 `workbench.json` 扩展读取/回写 `desktop` 段，**严禁改动 `config.yaml` 投影白名单**）
  - `repo/video_workbench/core/proxy.py` & `repo/video_workbench/core/ffmpeg_errors.py`（新增：H.264 代理预览生成与 FFmpeg 硬编 stderr 归因）
  - `repo/scripts/check_colors.py`（扩展支持扫描 `desktop/src/**` 的 `.ts/.tsx/.css`）
  - `repo/scripts/accept_desktop_package.py`（新增：Electron + sidecar 双轨打包验收脚本）
  - `repo/tests/wb/test_sidecar_pipe.py`、`repo/tests/wb/test_proxy_and_hwenc.py` 等新增后端回归测试
  - `repo/AGENTS.md`（由 `lead` 在 `M0` 增量追加 §七 新桌面壳红线条款）、`repo/THIRD_PARTY_NOTICES.md`、`repo/LICENSE` 附注

- **严禁改动清单（Hard Non-Goals）**：
  - `repo/bili_scribe/**`（参考侧原件，任何情况严禁修改）
  - 6 份字节锁定提示词 `repo/video_workbench/resources/prompts/*.txt`
  - 字节锁定 vendored 文件：`repo/video_workbench/core/summary/roles.py`、`repo/video_workbench/core/summary/summarizer.py`、`repo/video_workbench/infra/notecache.py`
  - `repo/video_workbench/infra/db.py`（禁止破坏既有 SQLite 表结构，增量缓存/队列状态优先用独立 JSON 或向后兼容的幂等表）
  - `repo/video_workbench/web/**`（`M0–M5` 期间保持原样作为回退双轨基线）
  - `repo/scripts/sync_mirror.py` 与 `repo/scripts/accept_frozen_package.py` 的既有断言口径

### 1.3 `AGENTS.md` 仓库红线清单（全体 `ds` 成员开工必读）

> 以下条款均来自 `repo/AGENTS.md` 血泪事故沉淀，违反任意一条直接打回：

1. **零 TCP 端口与严格 CSP 红线**：Electron 渲染进程 `connect-src 'none'` 不得放松；与 Python sidecar 通信**只准走 Windows Named Pipe**，本地视频流只准走只读白名单协议 `wb-media://`，禁止启动任何 HTTP/WebSocket 监听端口。
2. **颜色零硬编码守卫（`scripts/check_colors.py`）**：除 `tokens.css`（及对应 `desktop/src/styles/tokens.css`）外，全前端 `.css/.ts/.tsx/.html` **严禁出现 `#RRGGBB`、`#RGB`、`rgb()`、`rgba()`、`hsl()`**；图标与 Canvas 绘图须通过 `getComputedStyle` 读取语义变量。
3. **协议与字体合规红线**：全仓代码严守 **MIT License**，禁止引入 GPLv3/AGPL 依赖（如 `QFluentWidgets` 等）；**严禁打包 `SF Pro`、`Axiforma`**；仅使用 `Geist`（SIL OFL）+ `MiSans`（不可改字形，须在 `THIRD_PARTY_NOTICES.md` 与「关于」页声明小米版权）。
4. **`config.yaml` 与 `workbench.json` 隔离红线**：`bili_scribe/config.py` 对 `config.yaml` 未知键和 `SKIN_KEYS`（仅 `ark | exhibition`）会直接抛 `ValueError`；`studio` / `system`、快捷键配置、Dockview 布局、通知声音设置等**一律存 `workbench.json`**，向 `config.yaml` 投影时 `studio` 映射为 `ark`。
5. **字节锁与 `.gitattributes` 规范**：绝对不碰 `resources/prompts/*.txt` 和 3 个 vendored `.py` 文件；新增任何二进制或字节敏感字体/资源必须在 `.gitattributes` 确认 `-text` 防 LF 改写。
6. **大文件局部编辑与符号名引用**：禁止对大文件做「read 全文 + write 整写」（防止 token 截断丢尾部），一律用精确局部替换并核对 `git diff --numstat`；文档与评审报告引用代码位置一律用**模块/函数/符号名**，禁止依赖易漂移的行号。
7. **牙齿（故意改坏验红）隔离**：只能在 `%TEMP%` 临时副本或通过环境变量重定向（如 `WB_SOURCE_OVERRIDE` 风格）做改坏验红，**禁止覆盖回写仓库工作区文件**。
8. **新建测试立即入暂存**：新建 `tests/wb/*.py` 或 `desktop/tests/**` 后立刻通知 `lead` 执行 `git add`（只 add 不 commit），防止未跟踪文件在工作流清理中被误删。
9. **唯一 Git 写权与规范提交**：子代理严禁执行任何 Git 写操作；由 `lead` 使用 `git commit -m "<msg>" -- <显式 pathspec>` 提交，并用 `git log --oneline -1` 现读验证，禁止不带 `-- <paths>` 提交。
10. **验收证据硬门槛**：
    - 任何声称「测试/lint 通过」的汇报必须附带**命令原文 + 扫描范围 + 实际输出读数**；
    - 每次真窗验收前后必须记录并比对 3 份真实配置文件（`~/.video-workbench/config.yaml`、`~/.bili-scribe/config.yaml`、`~/.bili-scribe/workbench.json`）的 sha256，确保不被测试污染。

---

## 第二章｜`ds` 多智能体团队编制与协作铁律

### 2.1 团队角色矩阵

| 角色代号 | 核心定位 | 独占可写范围（Write Scope） | 硬性禁区 | 停止与交付条件 |
|---|---|---|---|---|
| **`lead`**（主控） | 统筹分派、唯一 Git 写者、唯一用户汇报口 | `AGENTS.md`（M0 补充）、`THIRD_PARTY_NOTICES.md`、`LICENSE` 附注、发布期版本号 | M0–M5 期间不直接手写业务源码；未获审查签字与用户确认不 `git commit` | 按 `M0→M6` 顺序驱动；每阶段收齐测试/截图证据 → 经 `spec-and-quality-reviewer` 签 `APPROVED` → 交用户确认 → 带 pathspec 提交 |
| **`backend-sidecar-implementer`** | Python sidecar 管道、代理媒体、硬件归因与增量 RPC | `video_workbench/desktop.py`（仅 `--sidecar-pipe`）、`video_workbench/app/sidecar.py`、`service.py`（增量）、`config.py`（`workbench.json` 扩展）、`core/proxy.py`、`core/ffmpeg_errors.py`、`tests/wb/test_sidecar_pipe.py`、`tests/wb/test_proxy_and_hwenc.py` | 禁碰 `bili_scribe/**`、`resources/prompts/**`、`core/summary/{roles,summarizer}.py`、`notecache.py`、`db.py` 既有表、`desktop/src/**`、Git 写命令 | 新增 `pytest` 用例全绿；`tests/wb` 原有全量回归全绿；改动文件 `ruff check` & `ruff format --check --diff` 0 报错 |
| **`electron-shell-implementer`** | Electron 主进程、Win11 原生外壳与 Preload 安全桥 | `desktop/electron/**`、`desktop/package.json`、`desktop/electron-builder.yml`、`scripts/accept_desktop_package.py` | 禁碰 `video_workbench/**/*.py`、`desktop/src/**`、Git 写命令 | TypeScript 编译 0 错；Named Pipe 启动/防孤儿/206 Range `wb-media://` / Snap Layouts / 任务栏进度 / 副屏 Clean Feed 实测通过 |
| **`ui-system-dock-implementer`** | 设计系统、3+1 皮肤、Radix 控件、Dockview 多屏引擎 | `desktop/src/styles/**`、`desktop/src/theme/**`、`desktop/src/components/ui/**`、`desktop/src/dock/**`、`desktop/src/layout/**`、`desktop/assets/fonts/**`、`scripts/check_colors.py` | 禁碰 `video_workbench/**`、`desktop/electron/**`、Git 写命令 | `check_colors.py` 0 命中；3+1 皮肤双视口对比度达 AA；Dockview 浮动/Popout/双向合并单测通过 |
| **`pro-editor-timeline-implementer`** | Keymap、右键、拖拽、专业时间轴、历史栈、恢复、队列与业务页 | `desktop/src/keymap/**`、`desktop/src/history/**`、`desktop/src/recovery/**`、`desktop/src/pages/**`、`desktop/src/panels/**` | 禁修改 `tokens.css` 强塞颜色、禁写硬编码颜色、禁碰 `video_workbench/**`、Git 写命令 | 3 套快捷键与焦点屏蔽单测通过；时间轴缩放/缓存条/历史跨步/软解降级/7 大业务页联调绿 |
| **`qa-e2e-parity-implementer`** | 自动化测试、Playwright 真窗双皮肤双视口截图与打包验收 | `desktop/tests/**`、`desktop/e2e/**`、`scripts/shoot_desktop.py` | **禁改任何产品源码**（发现 Bug 报 `BLOCKED` 退回 `lead`）；禁止触碰用户真实配置；禁 Git 写命令 | Vitest 单测 + Playwright Electron 真窗 E2E + 三皮肤双视口（1280×800 / 1100×720）截图自检全绿 |
| **`spec-and-quality-reviewer`** | 独立双阶段只读审查员 | **无（纯 Read-Only）** | 严禁写入任何文件或运行改写磁盘的命令 | 每里程碑对照 `decisions-desktop-pro-redesign.md` + `DESIGN.md` + `AGENTS.md` 依次审 ① Spec Compliance ② Code Quality，全过签 `APPROVED` |

### 2.2 协作五条铁律

1. **串行里程碑，严格门禁**：`M0 → M1 → M2 → M3 → M4 → M5 → M6`。每个里程碑结束必须走完：`自测全绿 → qa-e2e 截图与回归 → spec-and-quality-reviewer 签 APPROVED → 向用户汇报实测证据 → 获确认后 lead 带 pathspec commit`。
2. **上下文自包含派工**：`lead` 派发子代理时必须附上对应里程碑的完整契约、写权边界和自检命令原文。
3. **跨层契约先冻结后并行**：`M0` 先锁定 Named Pipe 协议与 TypeScript IPC 类型定义文件（`desktop/shared/ipc-contract.ts`），Electron 主进程与前端严格共享同一份类型真源。
4. **严禁顺手改外部文件**：`lead` 需核查每笔 `git status --porcelain`，发现子代理越界写盘立即驳回。
5. **严禁假绿跳过**：`pytest` / `vitest` / `playwright` / `check_colors.py` 任一条非 0 退出码均视为失败。

---

## 第三章｜核心技术架构与数据契约规格

### 3.1 Windows Named Pipe JSON-RPC 2.0 通信与防孤儿机制

1. **管道命名**：`\\.\pipe\wb-rpc-<electronPid>-<randomHex8>`，由 Electron 主进程通过命令行 `--sidecar-pipe <pipeName>` 传给 Python sidecar。
2. **帧协议（解决粘包与大载荷）**：
   - 每条消息为 **`4 字节大端无符号整数（payload_byte_len） + UTF-8 JSON 字节`**。
   - 单帧上限放宽至 `32 MiB`（满足 4000 段字幕/高分辨率波形 `peaks` 数组一次返回，超长流亦可分块）。
3. **双向多路复用 JSON 封包**：
   - **Request**（Client → Python）：`{"v": 1, "type": "req", "id": "uuid", "method": "subtitle.get", "params": {...}}`
   - **Response**（Python → Client）：`{"v": 1, "type": "res", "id": "uuid", "ok": true, "result": ...}` 或 `{"v": 1, "type": "res", "id": "uuid", "ok": false, "error": {"code": "VALIDATION", "message": "...", "detail": ...}}`
   - **Push Event**（Python → Client，接管 `EventBus.set_sink`）：`{"v": 1, "type": "evt", "name": "job.updated", "payload": {...}}`
   - **Heartbeat**（双向每 5s）：`{"v": 1, "type": "ping"}` / `{"v": 1, "type": "pong"}`
4. **Python Sidecar 入口与并发调度**：
   - `video_workbench/desktop.py` 新增 `--sidecar-pipe` 参数；在 `create_window` 之前分叉进入 `app/sidecar.py:serve_pipe(pipe_name, config_path)`。
   - 服务端用 `win32file.CreateNamedPipe` / Python `ctypes`（`kernel32.CreateNamedPipeW` + Overlapped I/O 或双线程收发队列：读循环入线程池分发 `WorkbenchService.dispatch()`，写队列线程串行 `WriteFile` 发送 Response 与 `EventBus` 推送），**零第三方 C 扩展编译依赖**。
   - Electron 主进程在加载 `sidecar` 前，通过 Win32 `CreateJobObjectW` + `SetInformationJobObject(JobObjectExtendedLimitInformation, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)` 将 sidecar 进程句柄绑定到 Job Object；退出时先发送 `{"method": "app.shutdown"}`（超时 2s 后强杀 Job）。
5. **Preload 安全边界**：
   - 主窗口 `BrowserWindow` 强制：`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`、`webSecurity: true`。
   - Preload 仅暴露最小安全桥 `window.wbDesktop`：`rpc(method, params)`、`onEvent(cb)`、`shell`（主题/窗口/副屏/对话框/拖拽路径解析/通知/防睡眠）、`mediaUrl(absPath)`（生成签名 `wb-media://` URL）。

### 3.2 `wb-media://` 只读流式媒体协议与 Proxy 代理工作流（A-1）

1. **安全白名单协议**：
   - Electron 主进程注册 `protocol.handle('wb-media', ...)`（在 `app.whenReady()` 前 `protocol.registerSchemesAsPrivileged` 开启 `stream: true, supportFetchAPI: true, bypassCSP: false`）。
   - 请求格式：`wb-media://local?path=<encodeURIComponent(absPath)>`（或短时映射 token），主进程先向 sidecar 校验或对照已授信根目录列表（`media_root`、`cache_root`、用户通过对话框/拖拽显式导入的文件路径集合）——**拒绝任意越权系统路径读取**。
   - **完整 `HTTP 206 Partial Content` 实现**：读取请求头 `Range: bytes=<start>-<end>`，使用 `fs.createReadStream(filePath, { start, end })` 返回 `206`、精确 `Content-Range: bytes start-end/total`、`Content-Length`、`Accept-Ranges: bytes` 与正确 MIME（`.mp4` / `.webm` / `.m4a` / `.wav` / `.png` / `.jpg`），无 `Range` 头返回 `200`。
2. **H.264 Proxy 代理工作流（`core/proxy.py`）**：
   - 触发时机：① 项目载入或本地导入时 `probe` 发现视频编码属于 Chromium 开源版不支持集合（`hevc`, `h265`, `av1`, `prores`, `vp9` 高位深, 非 mp4/mov 容器如 `.mkv`/`.flv`/`.ts`）；或 ② 用户在设置/切片台开启「始终使用代理剪辑」。
   - 缓存位置：`<cache_root>/proxies/<project_id>_<source_sha8>_proxy.mp4`。
   - 转码规格：视频最大短边 `720p`（保持原纵横比且宽高偶数对齐），编码优先 `encoder_video_args` 探测（`h264_nvenc` / `h264_amf` / `h264_qsv` → 兜底 `libx264 -preset veryfast -crf 24`），关键帧间隔 `-g 15`（保证帧级 Seek 丝滑响应），像素格式 `yuv420p`，音频 `aac 128k`；全过程走 `low_priority_flags()` + `heavy_concurrency()` 信号量保护。
   - 状态广播：通过 `EventBus` 推送 `media.proxy.status`（`{ project_id, status: "none"|"queued"|"building"|"ready"|"error", progress, proxy_path, codec, reason }`），直接驱动时间线顶部缓存色条；**所有导出/切片/合并动作严格绑定原始母版路径，禁止使用代理文件做最终渲染**。

### 3.3 新增后端增量 RPC 清单与配置扩展结构

在保留既有 131 条 RPC 基础上，新增以下 14 条白名单 RPC（全部入 `service.py:_register_rpc`）：

| RPC 方法 | 参数 / 返回核心字段 | 归属模块 |
|---|---|---|
| `app.desktop_prefs.get` | 无 → `{ skin, mica_enabled, sound_mode, keymap_preset, custom_keymaps, active_layout, saved_layouts, dev_tools_visible }` | `config.py` / `workbench.json` |
| `app.desktop_prefs.put` | 局部更新上述字段（原子写 `workbench.json`，若含 `skin` 则投影同步 `config.yaml` 兼容键） | `config.py` |
| `system.hardware.summary` | 无 → `{ encoder_active, encoders_available, cuda_ready, cuda_reason, gpu_name, cpu_threads, heavy_concurrency, disk_free_bytes }` | `infra/resources.py` |
| `media.proxy.status` | `{ project_id }` → 代理状态、编码格式、是否需要代理、代理路径 | `core/proxy.py` |
| `media.proxy.ensure` | `{ project_id, force?: bool }` → 提交后台 Proxy 生成任务并返回 `job_id` | `core/proxy.py` |
| `media.proxy.clear` | `{ project_id? }` → 清理单项目或全量过期 Proxy 缓存释放空间 | `core/proxy.py` |
| `workspace.recovery.get` | 无 → 读取 `~/.video-workbench/recovery/session-recovery.json`（含 `dirty` 标志） | `core/recovery.py` |
| `workspace.recovery.save` | `{ dirty: bool, snapshot: {...} }` → 原子覆盖写入（`.tmp` + `os.replace`） | `core/recovery.py` |
| `workspace.recovery.clear` | 无 → 置 `dirty=false` 并清空草稿缓存 | `core/recovery.py` |
| `export.queue.list` | 无 → 返回当前导出/合并队列全部条目（含估算大小、当前编码器、错误归因码） | `app/service.py` |
| `export.queue.enqueue` | `{ items: [...] }` → 执行目标盘 `1.5×` 空间硬预检后入队 | `app/service.py` |
| `export.queue.control` | `{ id, action: "pause"\|"resume"\|"cancel"\|"up"\|"down"\|"clear_done" }` | `app/service.py` |
| `export.queue.retry_software` | `{ id, apply_all_pending?: bool }` → 强制 `force_software=True`（`libx264`）重跑失败硬编任务 | `core/exporter.py` |
| `fs.probe_drop` | `{ paths: string[] }` → 展开拖入文件夹、识别媒体/字幕类型并返回可导入清单 | `core/importer.py` |

### 3.4 视觉 Token、双层材质与字体/合规规范

1. **双层材质 CSS 类契约**：
   - `.wb-shell-surface`（外壳层：标题栏、菜单、弹窗、设置页）：允许 `data-mica="on"` 时配合半透明面板底色与原生 Win11 Mica 穿透；
   - `.wb-pro-surface`（生产层：时间线、播放器框、字幕编辑表格、波形图、检视面板）：**强制 `backdrop-filter: none !important;`、全不透明 `var(--panel)`/`var(--bg)`、`1px solid var(--line)`**。
2. **字号与字体契约**：
   - 保持 `DESIGN.md` 4 档字号（`--text-xs: 12px`、`--text-sm: 13px`、`--text-md: 15px`、`--text-lg: 18px`），**全站最小字号 12px**。
   - 字体栈：`--font-sans: 'Geist', 'MiSans', 'Microsoft YaHei UI', sans-serif;`，`--font-mono: 'Geist Mono', 'MiSans', 'Cascadia Mono', monospace;`；数字统一加 `.tnum { font-variant-numeric: tabular-nums; font-feature-settings: "tnum" 1; }`。
3. **版权合规**：
   - `desktop/assets/fonts/` 仅放 `Geist-*.woff2`、`GeistMono-*.woff2`、`MiSans-*.woff2`；
   - 根目录 `THIRD_PARTY_NOTICES.md`、`LICENSE` 附注、以及软件内「设置 → 关于」卡片逐字写明 MiSans 归属小米科技有限责任公司及其许可约束。

### 3.5 Dockview 布局 Schema 与 Clean Feed 多屏同步协议

1. **布局持久化 Schema（存入 `workbench.json -> desktop.saved_layouts`）**：
   ```ts
   export interface WorkspaceLayoutPreset {
     id: string;
     name: string;
     readonly?: boolean; // 3 套出厂预设为 true
     workspaces: Record<StageKey, SerializedDockview>; // 7 阶段各自布局树
     floatingPanels: Record<'jobs' | 'history' | 'exportQueue', {
       mode: 'docked' | 'floating' | 'popout';
       bounds?: { x: number; y: number; width: number; height: number; displayId?: number };
     }>;
   }
   ```
2. **异常多屏坐标安全回笼**：恢复布局或 `popout` 坐标前，主进程通过 `screen.getDisplayMatching(bounds)` 检查目标矩形是否与任意在线显示器的 `workArea` 有至少 `64×64` 像素交集；若无（副屏已拔掉），自动居中回笼至主屏并调整不超出主屏工作区。
3. **Clean Feed 副屏净画协议**：
   - 主进程维护唯一 `cleanFeedWindow: BrowserWindow | null`，挂载极简路由 `#/clean-feed`（零菜单、零滚动条、仅视频画面 + 字幕叠层 + 可选安全区虚线框）；
   - 主窗播放器每帧播放状态变化 / `seek` / 字幕更新时，通过 `preload -> ipcRenderer.send('clean-feed:sync', state)` 零延迟镜像到副屏窗，支持 `Esc` 或副屏双击退回。

### 3.6 三大快捷键方案权威对照表与 Keymap 引擎

内置 `Premiere Pro`（默认）、`DaVinci Resolve`、`剪映（CapCut）` 三套映射（下表为核心高频动作基线，完整清单落地于 `desktop/src/keymap/presets.ts`）：

| 命令 ID | 中文动作名 | Premiere Pro（默认） | DaVinci Resolve | 剪映（CapCut） |
|---|---|---|---|---|
| `transport.playPause` | 播放 / 暂停 | `Space` | `Space` | `Space` |
| `transport.shuttleBack` | 倒放 / 减速 | `J` | `J` | `J` |
| `transport.shuttleStop` | 停止穿梭 | `K` | `K` | `K` |
| `transport.shuttleFwd` | 快进 / 加速 | `L` | `L` | `L` |
| `transport.stepBack` | 上一帧 | `ArrowLeft` | `ArrowLeft` | `ArrowLeft` |
| `transport.stepFwd` | 下一帧 | `ArrowRight` | `ArrowRight` | `ArrowRight` |
| `mark.in` | 设入点 | `I` | `I` | `I` |
| `mark.out` | 设出点 | `O` | `O` | `O` |
| `edit.splitAtPlayhead` | 在播放头分割 | `Ctrl+K` | `Ctrl+B` | `Ctrl+B` |
| `edit.razorToolToggle` | 剃刀/分割工具 | `C` | `B` | `B` |
| `edit.rippleDelete` | 波纹/删除选中项 | `Shift+Delete` | `Backspace` | `Delete` |
| `timeline.zoomIn` | 时间轴放大 | `=` | `Ctrl+=` | `Ctrl+=` |
| `timeline.zoomOut` | 时间轴缩小 | `-` | `Ctrl+-` | `Ctrl+-` |
| `timeline.fitAll` | 适配全片缩放 | `Shift+Z` | `Shift+Z` | `Shift+Z` |
| `timeline.toggleSnap` | 开关句边界磁吸 | `S` | `N` | `N` |
| `history.undo` | 撤销 | `Ctrl+Z` | `Ctrl+Z` | `Ctrl+Z` |
| `history.redo` | 重做 | `Ctrl+Shift+Z` | `Ctrl+Shift+Z` | `Ctrl+Shift+Z` |
| `global.commandPalette` | 全局命令面板 | `Ctrl+Shift+P` | `Ctrl+Shift+P` | `Ctrl+Shift+P` |
| `global.search` | 全局搜索 | `Ctrl+F` | `Ctrl+F` | `Ctrl+F` |
| `preview.cleanFeed` | 副屏全屏净画切换 | `Ctrl+Alt+F` | `Ctrl+F`（全屏预览） | `F11` |
| `workspace.1..7` | 切换第 1~7 工作区 | `Ctrl+1` ~ `Ctrl+7` | `Ctrl+1` ~ `Ctrl+7` | `Ctrl+1` ~ `Ctrl+7` |

- **导入/导出格式**：`{ "schema": "wb-keymap-v1", "basePreset": "premiere", "overrides": { "edit.splitAtPlayhead": "Ctrl+B" } }`；绑定键冲突时在设置界面同一作用域内以 `--danger` 红框告警，需用户确认覆盖或取消。

### 3.7 历史栈、崩溃恢复与 FFmpeg 硬编错误归因表

1. **Command Pattern 历史栈**：所有字幕批量/单条编辑、切片候选调整、合并片段编排均生成不可变指令对象进栈（上限 100 步），面板展示 `[时间戳] 操作名（如：分割字幕 #42 / 调整切片入点 → 01:12.400）`；点击第 `k` 步时按当前指针方向顺序调用 `undo()` 或 `redo()`，保证状态严格可逆。
2. **FFmpeg 硬件编码 stderr 归因规则（`core/ffmpeg_errors.py`）**：

| 匹配特征（不区分大小写） | 结构化错误码 | 界面展示原因（人话） | 是否允许一键降级 `libx264` |
|---|---|---|---|
| `out of memory` / `cannot allocate memory` / `cuda_error_out_of_memory` | `HWENC_OOM` | 显卡显存不足，无法初始化硬件编码器 | **是** |
| `incompatible` / `unsupported` / `does not support` / `driver version` / `nvenc api` | `HWENC_DRIVER_UNSUPPORTED` | 显卡驱动过旧或不支持当前分辨率/编码参数 | **是** |
| `no capable devices` / `session` / `openencodesessionex failed` | `HWENC_SESSION_LIMIT` | 显卡并发编码会话数已达上限（常见于 N 卡消费级 3/5/8 路限制） | **是** |
| `no space left on device` / `disk full` | `DISK_FULL` | 目标输出磁盘空间耗尽，请清理或更换输出路径 | 否（先清空间） |
| 其他硬编初始化失败（`h264_nvenc` / `h264_amf` / `h264_qsv` 退出非 0） | `HWENC_FAILED` | 硬件编码器异常退出（可展开查看 stderr 末 10 行） | **是** |

---

## 第四章｜M0~M6 七大里程碑施工拆解与验收门禁

> 每个里程碑严格执行：**实现 → 独立测试 → 只读双阶段审查（`spec-and-quality-reviewer`）→ 用户确认 → `lead` 提交**。

### `M0`｜双轨工程底座、Named Pipe Sidecar、`wb-media://` 协议与红线接入
- **目标**：搭建 `desktop/`（Electron + Vite + React + TS）空壳，跑通 Named Pipe 双向 RPC、`EventBus` 实时推送、Windows Job Object 防孤儿、`wb-media://` 206 Range 播放、以及 `AGENTS.md` / `check_colors.py` 扩展。**旧版 `pywebview` 保持 100% 可启动。**
- **写权分配**：`backend-sidecar-implementer`（`desktop.py` 增量、`app/sidecar.py`、`test_sidecar_pipe.py`）+ `electron-shell-implementer`（`desktop/package.json`、`desktop/electron/**`、`desktop/shared/ipc-contract.ts`）+ `lead`（`AGENTS.md` §七、`check_colors.py` 扩展）。
- **机械验收门禁**：
  1. `pytest tests/wb -q` 全绿（含新增 `test_sidecar_pipe.py` 验证长度前缀封包、131 条既有 RPC 转发、EventBus 推送）；
  2. Electron 启动测试：拉起 sidecar 后，`window.wbDesktop.rpc('app.info')` 成功返回真配置；`netstat -ano` 证明**零新增监听 TCP 端口**；强杀 Electron 主进程后 sidecar 进程随之消失；
  3. `wb-media://` 加载测试视频并拖动至 50% 位置能触发 `206 Partial Content` 且画面正常解码；越权路径（如 `C:\Windows\System32\...`）被拒绝；
  4. `check_colors.py --root desktop/src` 返回 0。

### `M1`｜设计系统（3+1 皮肤 / `Geist + MiSans` / 双层材质 / Radix 控件 / 动效 / 光标）
- **目标**：建成工业级 UI 基础组件库与字体/皮肤系统，彻底消除原生 `<select>`、无主次按钮和字体缺项问题。
- **写权分配**：`ui-system-dock-implementer` + `lead`（`THIRD_PARTY_NOTICES.md`、`LICENSE` 附注）。
- **核心交付**：
  - `desktop/assets/fonts/` 离线落盘 `Geist` + `MiSans`；`tokens.css` 落地 `studio`（默认）/ `ark` / `exhibition` 三套全量语义变量；
  - `ThemeMenu`（顶栏皮肤总按钮 + 弹出 3+1 折叠菜单）与双层材质类（`.wb-shell-surface` / `.wb-pro-surface`）；
  - Radix UI 封装全套基础控件：`Select` / `Combobox`（悬停选项强制 `cursor: pointer`）、`Dialog`、`Popover`、`Tooltip`、`Toolbar`（主次按钮分级 + More 折叠）、`Toast`；
  - `motion.css`（120–160ms 切换与弹层动效 + `prefers-reduced-motion`）与全站矢量 `Icon` 组件（1.5px 线宽 + 像素对齐）。
- **机械验收门禁**：
  1. `check_colors.py --root desktop/src` 返回 0；
  2. 组件库 Storybook/Showcase 路由在三套皮肤（`studio` / `ark` / `exhibition`）下对比度检查全项 ≥ 4.5:1；
  3. `tests/wb/test_config*.py` 验证切换 `studio`/`system` 后 `config.yaml` 仅落兼容值 `ark`/`exhibition`，`bili_scribe` 加载 `config.yaml` 零报错。

### `M2`｜Win11 原生外壳融合（标题栏 Snap Layouts / Mica / 任务栏进度 / 提示音 / DPI v2 / 副屏净画 / 防睡眠）
- **目标**：把 Electron 桌面宿主磨平到 Win11 一等公民水准。
- **写权分配**：`electron-shell-implementer`。
- **核心交付**：
  - 38px 融合无边框标题栏 + 动态 `setTitleBarOverlay`（三套皮肤及系统深浅切换实时同步，**根治浅色黑边**）+ 原生悬停最大化 Snap Layouts 保留 + 可选 Mica；
  - `requestSingleInstanceLock` 单实例唤醒；`powerSaveBlocker` 与后端运行中任务联动防睡眠；
  - 任务栏进度条与颜色状态（`setProgressBar`）+ 后台任务完成/失败 `flashFrame` + 原生 Windows Toast（点击跳转对应任务/项目）+ 3 档提示音（Web Audio / 本地 wav 零外链）；
  - `CleanFeedWindow` 副屏全屏净画预览（枚举多显示器、实时帧/字幕/安全区同步、单屏 F11 退化）。
- **机械验收门禁**：
  1. 真窗实测（100% + 150% 跨屏 DPI 拖动）界面与矢量图标无发虚、`MinimumSize` 自适应；
  2. 切换 `exhibition` 浅色皮肤后截顶栏像素采样验证标题栏为浅色 `#F7F7F5`；
  3. Mock 触发任务 50% / 成功 / 失败验证 `setProgressBar` 调用参数、Toast 派发及提示音门控；
  4. 多屏或虚拟副屏测试开启 Clean Feed 无边框窗口并同步播放头跳转。

### `M3`｜Dockview 自由停靠、7 阶段工作区、全局活动项目上下文与 3 大浮窗/独立副窗
- **目标**：用专业工作区布局取代单路由死页面与大小飘忽的模态任务中心。
- **写权分配**：`ui-system-dock-implementer` + `backend-sidecar-implementer`（`app.desktop_prefs.*`）。
- **核心交付**：
  - 7 阶段顶栏切换（`新建采集` · `素材库` · `字幕台` · `总结台[项目/轻量双模式]` · `切片台` · `合并导出` · `发布`）+ 全局「当前激活项目」胶囊与下拉切换；
  - 每个工作区内部由 `Dockview` 托管面板分割与折叠记忆；
  - **任务中心 / 历史记录栈 / 导出队列** 三大全局工具面板实现「停靠 / 主窗内浮动（固定最小 `560×440`、切 Tab 尺寸零变化、可拖动/八向缩放）/ Popout 独立 OS 窗口（支持拖回主窗）」三态切换；
  - 3 套内置只读布局预设 + 自定义多屏布局保存/恢复 + 断屏坐标安全回笼。
- **机械验收门禁**：
  1. 自动化测试切换任务中心全部 9 个分类 Tab，断言面板外框 `width`/`height` 严格保持一致（零坍缩）；
  2. Popout 独立窗创建、跨屏坐标保存、模拟副屏移除后安全回笼主屏单测通过；
  3. 三套皮肤 × 双视口（`1280×800` + `1100×720`）无横向滚动条、无文字重叠截图自检。

### `M4`｜Windows 键鼠生态（3 套快捷键 + 重绑 / 强右键 / 资源管理器拖拽 / 命令面板 / Scrubby）
- **目标**：打通 PR/DaVinci/PS 级高频键鼠操作肌肉记忆。
- **写权分配**：`pro-editor-timeline-implementer` + `backend-sidecar-implementer`（`fs.probe_drop`）。
- **核心交付**：
  - Keymap 引擎 + `Premiere Pro`（默认）/ `DaVinci Resolve` / `剪映` 三套映射表 + 设置页快捷键重绑/冲突预警/JSON 导入导出 + 输入框焦点自动屏蔽单字母热键；
  - 全站 Radix `ContextMenu`（素材库 / 字幕行 / 时间轴 / 任务中心 / 导出队列），含资源管理器定位、复制路径、默认播放器打开、`Ctrl/Shift` 多选批量操作；
  - Windows 资源管理器拖拽文件路径提取（`webUtils.getPathForFile`）+ `fs.probe_drop` 文件夹递归扫描，覆盖新建采集/素材库/合并队列/切片台/字幕台/轻量总结；
  - `Ctrl+Shift+P` 全局命令面板 + 全数字参数控件升级为 `ScrubbyNumberInput`。
- **机械验收门禁**：
  1. 快捷键方案切换、`input` 聚焦屏蔽单键、冲突检测标红、`Esc` 退出命令面板单测全绿；
  2. Electron E2E 验证向素材库/字幕台模拟拖拽本地路径触发 `fs.probe_drop` 并正确入栏；
  3. 鼠标在 Scrubby 标签横向拖拽 + `Shift`/`Alt` 修饰键倍率与双击复原断言通过。

### `M5`｜专业剪辑核心（Proxy 代理与缓存色条 / 无极缩放时间轴 / 历史栈 / 崩溃恢复 / 导出队列与软解降级）
- **目标**：把「专业生产力闭环」彻底做实。
- **写权分配**：`backend-sidecar-implementer`（`core/proxy.py`、`core/ffmpeg_errors.py`、`workspace.recovery.*`、`export.queue.*`、`system.hardware.summary`）+ `pro-editor-timeline-implementer`。
- **核心交付**：
  - H.264 Proxy 自动检测与后台生成 + 导出严格回绑原片；
  - 专业单轨时间轴：Minimap 全览导航条、`Alt+滚轮` 指针中心无极缩放、`Ctrl+滚轮` 平移、`Shift+Z` 适配、`J/K/L` 倍速穿梭、`I/O` 设出入点、点击直输时间码、顶部 `4px` 缓存色条（灰/琥珀/绿/红）；
  - 状态栏升级：轻量进度条 + 渲染倍率/ETA + 异构硬件徽章（`NVENC`/`AMF`/`QSV`/`CPU` + `CUDA`）+ 磁盘空间；
  - Command Pattern 可视化历史记录栈面板（近 100 步中文动作、跨步非破坏跳转）；
  - 10s/2s 增量自动保存 `session-recovery.json` + 启动检测异常崩溃「一键恢复现场 / 放弃」弹窗；
  - 独立导出队列面板 + 1.5× 目标盘空间硬预检 + FFmpeg 硬编错误归因 + 「一键软解（libx264）重试此项 / 后续全部降级」。
- **机械验收门禁**：
  1. `pytest tests/wb/test_proxy_and_hwenc.py` 验证 HEVC 识别、Proxy 命令构建、4 类 FFmpeg stderr 归因、1.5× 空间拦截与 `force_software=True` 重跑；
  2. 前端单测验证时间轴缩放到帧级时指针时间点锚定误差 ≤ 1 像素、历史栈跨步跳转后状态完全一致、崩溃标 `dirty=true` 时首屏弹出恢复卡；
  3. 真实本地 4K HEVC/H.264 视频验证 Proxy 自动生成、缓存条变绿、拖动 Seek 零卡顿。

### `M6`｜7 大业务页面全量迁移收口、图 1~6 瑕疵清零、双轨打包与全量验收
- **目标**：补全全部 7 个阶段工作区及设置页的精细交互与视觉打磨，完成双轨打包，使新桌面端可作为正式发版产物交付。
- **写权分配**：`pro-editor-timeline-implementer` + `electron-shell-implementer` + `qa-e2e-parity-implementer` + `lead`。
- **核心交付**：
  - 7 大工作区 + 设置页（完整复用 `DESIGN.md` `styles__card` 结构 + `关于` 页 MiSans 版权声明）全量上线；
  - 图 1~6 瑕疵清零核查：任务中心状态全中文、100% 终态文案准确、演示按钮默认隐藏、轻量总结表单对齐去重、工具栏主次分层、全站自定义下拉与光标契约；
  - 双轨打包脚本：`electron-builder` 打包 `Electron` 主壳 + 内嵌 `PyInstaller` 产出的 `VideoWorkbenchSidecar`（保证原有 `accept_frozen_package.py` 与新 `accept_desktop_package.py` 各自 100% 通过）；
  - 全量双皮肤（`studio` / `ark` / `exhibition`）× 双视口（`1280×800` / `1100×720`）真窗 E2E 截图集与零控制台报错验收。
- **机械验收门禁**：
  1. `pytest tests/wb -q` 全量绿灯；
  2. `ruff check .` 与 `ruff format --check --diff .`（按 `AGENTS.md` 口径给出完整读数）；
  3. `scripts/check_colors.py --root desktop/src` 返回 0；
  4. `scripts/accept_frozen_package.py` + `scripts/accept_desktop_package.py`（含无端口检查、副屏 Clean Feed、拖拽入库、硬编软解降级、3 份真实配置文件前后 sha256 一致性）全绿。

---

## 第五章｜`AGENTS.md` 增量条款（供 `lead` 在 `M0` 合入）与 `ds` 开工检查单

### 5.1 需追加至 `repo/AGENTS.md` 第七节的硬条款

> - **新桌面壳（`desktop/`）五条不变量**：
>   1. 桌面壳严禁监听任何 TCP/HTTP/WS 端口，唯一通信渠道是 Windows Named Pipe（`--sidecar-pipe`）与白名单只读 `wb-media://` 协议；渲染进程 `connect-src 'none'` 不可放宽。
>   2. `scripts/check_colors.py` 同样守卫 `desktop/src/`（`.css/.ts/.tsx`），除唯一 Token 真源外零硬编码颜色。
>   3. `studio` / `system` 皮肤名与按键映射、布局数据一律写 `workbench.json`；向 `config.yaml` 投影时必须降回 `bili_scribe` 认识的 `ark | exhibition`，否则参考侧启动必抛 `ValueError`。
>   4. 全仓保持 MIT 协议，严禁引入 GPLv3 依赖与禁分发字体；`MiSans` 不可改字形或单独拆包分发，且须保留 `THIRD_PARTY_NOTICES.md` 与「关于」页声明。
>   5. `M0–M5` 期间不得破坏 `video_workbench/desktop.py` 默认 `pywebview` 入口、`video_workbench/web/` 与 `scripts/accept_frozen_package.py`。

### 5.2 `ds` 启动 `M0` 前的 5 项核对动作

1. 核对工作区当前 `git status -sb` 干净，新建独立施工分支（如 `feat/desktop-pro-redesign`）。
2. 确认 Python 与 ruff 可执行路径（`C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe`）及代理环境变量就位。
3. 下载并校验 `Geist`（SIL OFL）与小米官方 `MiSans`（记录官方出处与版本至 `THIRD_PARTY_NOTICES.md`）。
4. 按 `M0` 角色表派发 `backend-sidecar-implementer` 与 `electron-shell-implementer`，先冻结 `desktop/shared/ipc-contract.ts`。
5. 每过一个里程碑，交 `spec-and-quality-reviewer` 审查并汇报小村确认后再 `git commit`。
