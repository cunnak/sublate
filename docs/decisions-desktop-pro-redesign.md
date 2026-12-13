# 决策档案：VideoWorkbench 专业桌面工作台重塑（Desktop Pro Redesign）

> 日期：2026-11-30
> 协作模式：`architect` 技术选型 + `grill`（强度 4 / 深挖）四轮对齐拍板
> 适用范围：`repo/desktop/`（新 Electron 桌面外壳与 React/TS 前端）及 `repo/video_workbench/`（增量 sidecar / 媒体代理 / 队列 / 恢复后端能力）
> 配套施工任务书：[docs/plan-desktop-pro-redesign.md](plan-desktop-pro-redesign.md)

---

## D0｜定位、核心痛点与总目标

将 VideoWorkbench 从「pywebview 单路由网页风工具」重塑为**兼顾 Windows 11 原生系统生态与 Premiere Pro / DaVinci Resolve / Photoshop 专业生产效率的桌面视频工作台**。在不计工期与研发规模的前提下追求效果最优，同时严守既有 Python 核心资产、MIT 开源协议与仓库工程红线。

本轮须闭环解决以下 **3 类共 21 项问题**：

1. **用户原始提出的 12 项 UI/UX 痛点**：
   - ① 次级面板（任务中心等）切 Tab 尺寸坍缩且锁死模态，需升级为尺寸稳定、可自由拖动/缩放/停靠/弹出的活面板；
   - ② 页面切换与返回动效生硬，弹窗缺进出场质感；
   - ③ 后台任务完成或失败缺少系统级提示机制（提示音、任务栏进度与状态色、后台闪烁、Windows Toast）；
   - ④ 轻量总结 `AV / BV` 文案重复、输入框与右侧按钮底边/高度不齐（图 3）；
   - ⑤ 工具栏按钮平铺同权、缺乏主次与工作流分组（图 4）；
   - ⑥ 原生 `<select>` 下拉列表与深浅皮肤割裂且无法定制选项悬停光标，全站缺系统化语义光标（图 5）；
   - ⑦ 顶栏深/浅双按钮占宽且不利扩展，需收口为单一皮肤总按钮 + 折叠弹出菜单（图 6）；
   - ⑧ 标题栏/系统菜单/设置页/对话框贴合 Win11 规范，而时间线/预览区/参数面板硬禁重度毛玻璃与大留白，优先保证信息密度与渲染性能（同时修复图 1/2 浅色模式下标题栏仍呈纯黑的已知缺陷）；
   - ⑨ 图标全矢量并做物理像素对齐防发虚，打包态完善 Per-Monitor DPI Aware v2，支持一键将预览画面全屏输出到副屏（Clean Feed）；
   - ⑩ 遵循 Windows `Ctrl` 键位习惯与强上下文右键菜单、支持资源管理器拖拽文件/文件夹直入媒体箱/时间线/字幕/合并队列、内置 Premiere Pro / DaVinci Resolve / 剪映三套快捷键方案切换与自由停靠多屏布局保存；
   - ⑪ 底栏常驻轻量进度条与时间线顶部缓存色条，实时透明反馈系统动作与素材就绪度；
   - ⑫ 可视化历史记录栈（Undo/Redo History）、无感增量自动保存与崩溃后一键恢复现场、独立导出队列与硬件编码失败一键软解降级。
2. **对标 DaVinci / PR / PS 复盘补齐的 5 项专业能力**：
   - ① 全站统一「当前激活项目上下文」，跨字幕/总结/切片/发布无缝衔接；
   - ② 时间轴升级为多级无极缩放（`Alt+滚轮` 指针中心缩放、`Ctrl+滚轮` 平移、`Shift+Z` 全览）+ 缩略导航条 + `J/K/L` 穿梭 + `I/O` 出入点 + 可点击时间码直输；
   - ③ Scrubby Sliders（滑块标签左右拖拽调参，`Shift` 10× / `Alt` 0.1× / 双击复原）与全局命令面板（`Ctrl+Shift+P`）；
   - ④ Windows 生产力护栏（重任务防睡眠锁 `powerSaveBlocker`、单实例锁、异构硬件引擎常驻状态徽章 + 渲染倍率/ETA、原生资源管理器定位/复制路径/默认播放器打开与长路径兼容）；
   - ⑤ 演播室中性灰（Studio Neutral）长时审片防疲劳皮肤。
3. **代码与截图实证抓出的 4 项现存隐蔽缺陷**：
   - ① 浅色模式下顶部标题栏仍为纯黑（`bili_scribe/desktop.py` 的 `SKIN_BG` 色值与 `tokens.css` 漂移且切换皮肤未动态重刷 DWM 标题栏）；
   - ② 任务中心混显英文 `succeeded`；
   - ③ 进度 100% 完成的字幕任务副标题仍残留 `优化中 108/108`；
   - ④ 任务中心底部常驻调试用「跑一个演示任务」按钮未做开发态收口。

---

## D1｜桌面技术栈选型（`architect` 拍板：方案 A + A-1）

### 1.1 候选方案对比

| 维度 | 方案 A：Electron + React + TS + Dockview + Python Sidecar（**选定**） | 方案 B：Tauri v2 (Rust) + React + TS + Dockview | 方案 C：PySide6 (Qt 6) + QtAds + libmpv |
|---|---|---|---|
| **Win11 原生外壳** | 官方内置 `titleBarOverlay`（原生保留 Snap Layouts）、`backgroundMaterial: 'mica'`、`setProgressBar`、`flashFrame`、`powerSaveBlocker`、`screen.getAllDisplays()`、`webUtils.getPathForFile()` | 需 Rust `windows-rs` 自写大量 Win32/COM（`WM_NCHITTEST`、`ITaskbarList3` 等）；本机未装 Rust 工具链 | 需 C++/ctypes 手写 Win11 DWM Mica 与无边框标题栏；`QFluentWidgets` 为 GPLv3 禁用 |
| **多屏自由停靠** | `dockview-react` 原生支持 Grid 分割、Tab 组、Popout 独立 OS 窗口且**支持双向拖回合并** | 独立 `WebviewWindow` 与 Dockview Popout 跨窗兼容性差，易退化为单向弹出 | `PySide6-QtAds` 原生停靠极强，但样式定制与现代富文本表现较差 |
| **视觉/字体/动效** | CSS/Canvas 全控制，120–160ms 精密过渡、Geist+MiSans 渲染与零偏差双层材质 | 同方案 A，但 `asset://` 大视频 Range Seek 历史坑较多 | QSS 精细动效与长文 Markdown/AI 对比视图研发成本高且易走样 |
| **本地高清解码** | 开源 Chromium 无专有 H.265/HEVC 硬解 → **配合 A-1 自动 H.264 Proxy 代理工作流**，顺带驱动时间线缓存色条 | 依赖系统 WebView2 扩展 | `libmpv` 原生硬解通吃 H.264/H.265/AV1 |
| **协议与迁移风险** | 全栈 MIT；零 TCP 端口；100% 保留 Python 后端与 `tests/wb`；`ds` 交付成功率最高 | MIT/Apache-2.0；引入 Rust 三语言维护成本高 | LGPLv3 动态链接合规约束多；全部 UI 需 Qt 重写 |

### 1.2 最终架构决策

- **前端与桌面壳**：**Electron（最新稳定 LTS，MIT）+ React 19 + TypeScript + Vite + Dockview（`dockview-react`，MIT）+ Radix UI（MIT）**。
- **后端核心零破坏保留**：`video_workbench/core/`、`app/`、`infra/`、`workers/`、既有 131 条 RPC、字节锁定的 6 份 `resources/prompts/*.txt`、`bili_scribe/` 与后端 `tests/wb` 全部原地保留。
- **零端口进程间通信**：Electron 主进程启动 Python sidecar（`python -m video_workbench.desktop --sidecar-pipe <pipe_name>` 或打包态 `VideoWorkbenchSidecar.exe --sidecar-pipe <pipe_name>`），通过 **Windows Named Pipe（`\\.\pipe\wb-rpc-<pid>-<nonce>`，4 字节大端长度前缀 + UTF-8 JSON-RPC 2.0 / 服务端推送事件流）** 通信。**全链路不监听任何 TCP/HTTP 端口**，继续严守 CSP `connect-src 'none'`（仅允许 `wb-media://` 本地只读流式播放与 `https:` B 站封面图）。
- **防孤儿进程绑定**：Electron 主进程在 Windows 上创建 Win32 Job Object（设置 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）并将 Python sidecar 及派生的 `ffmpeg`/`asr_worker`/`yt-dlp` 子进程纳入同一生命周期边界，主进程强杀时 OS 内核自动清理全部子进程。
- **流式本地媒体协议与 Proxy 策略（A-1）**：
  - Electron 主进程注册只读自定义协议 `wb-media://local/<token-or-encoded-path>`，完整实现 **`HTTP 206 Partial Content`（解析 `Range: bytes=start-end`、`Content-Range`、`Accept-Ranges: bytes`）** 以保障数 GB 录播文件的零延迟拖动 Seek；协议严格校验路径白名单（仅允许配置内的 `media_root` / `cache_root` / 已入库本地路径），防路径穿越。
  - 导入或打开项目时通过 `ffprobe` 检测编码与容器（如 `hevc`、`av1`、`prores`、非标准封装等 Chromium 开源版不支持直接解码的格式），或用户开启「高精度代理剪辑」，后台低优先级自动/一键生成 **轻量 H.264 Proxy 代理文件（720p/1080p `libx264`/`h264_nvenc` `fast` GOP=15s 关键帧对齐，音频保留原采样率）**；生成期间播放头与时间线缓存色条实时联动，导出成片始终引用**原始母版文件**，绝不用代理文件压制成片。

---

## D2｜开源协议与字体合规（Q7=A，Q10=A）

1. **MIT 协议守卫**：项目源代码继续保持 **MIT License**。严禁引入 GPLv3/AGPL 依赖（含 UI 组件库、图标库、编码封装库）。
2. **字体选型（`Geist` + `MiSans`）**：
   - **拉丁、数字与时间码主字体**：**`Geist`（`Geist Sans` + `Geist Mono`，SIL Open Font License 1.1）**，随应用离线内嵌 woff2。所有时间码（`HH:MM:SS:FF`）、文件大小、进度百分比、渲染倍率、帧率、参数数值一律强制启用 `font-feature-settings: "tnum" 1; font-variant-numeric: tabular-nums;` 确保数字跳动零水平抖动。
   - **中文字体**：**小米 `MiSans`**（按字重内嵌所需子集/常用 woff2 至 `desktop/assets/fonts/`）。
   - **字体回退链**：
     - 界面常规：`--font-sans: 'Geist', 'MiSans', 'Microsoft YaHei UI', sans-serif;`
     - 等宽/时间码：`--font-mono: 'Geist Mono', 'MiSans', 'Cascadia Mono', 'Consolas', monospace;`
3. **MiSans 知识产权合规硬要求**：
   - 严禁修改 MiSans 字形轮廓，严禁将 MiSans 字体文件单独拆出供第三方下载或纳入 MIT 再授权。
   - 必须在仓库根目录创建 `THIRD_PARTY_NOTICES.md`、在 `LICENSE` 末尾追加第三方字体声明指引，并在软件「设置 → 关于」界面显式展示：**「本软件界面中文字体使用了小米 MiSans 字体，该字体归小米科技有限责任公司所有并遵循《MiSans 字体知识产权许可协议》，不适用本软件的 MIT 开源再授权。」**

---

## D3｜工作区拓扑与自由停靠多屏布局（Q2=A，Q13=A）

1. **DaVinci 式 7 阶段工作区 + 全局激活项目上下文**：
   - 一级阶段切换栏固定 7 大工作区：**`新建采集` · `素材库` · `字幕台` · `总结台` · `切片台` · `合并导出` · `发布`**。
   - **「轻量总结」收拢为总结台双模式之一**：`总结台` 顶部提供清晰的模式切换（`项目总结` / `轻量总结`），消除左侧栏并列两个总结入口的冗余；同时顶栏全局命令面板（`Ctrl+Shift+P`）与快捷键支持一键直达「轻量总结」模式。
   - **全局统一活动项目上下文**：顶栏中间展示当前激活项目胶囊（含项目标题、时长/分辨率徽章、切换器）；在 `素材库` 选中或从 `字幕/总结/切片/发布` 任一工作区切换项目，全局上下文同步联动。
2. **区内自由停靠 + 三大全局浮动/独立 OS 副窗**：
   - 每个工作区内部由 `Dockview` 管理多面板树（支持拖拽分割、重排、Tab 合并、折叠与比例记忆）。
   - **三大全局工具面板**：`任务中心（Jobs）`、`历史记录栈（History）`、`导出渲染队列（Render Queue）`。它们**不再是锁死居中的阻塞式模态弹窗**，而是均支持三种形态无缝切换：
     1. **区内停靠（Docked）**：嵌入当前工作区侧边或底部面板槽位；
     2. **主窗内浮动（Floating）**：基于统一容器规范（**固定最小尺寸 `560×440`，切 Tab 绝不坍缩**，可自由拖拽标题栏移动、八向拖拽边缘缩放）；
     3. **独立 OS 副窗（Popout Window）**：点击面板右上角「弹出」或直接拖出主窗边界，通过 `Dockview Popout` 生成独立原生 Electron `BrowserWindow`（可拖至副屏长期驻留，且支持拖回主窗重新合并停靠）。
3. **多屏布局预设与持久化**：
   - 内置 3 套只读出厂预设：`单屏标准（Default）`、`双屏精剪（Dual Monitor Edit）`、`审片专注（Review Focus）`。
   - 支持保存/覆盖/重命名/删除用户自定义布局（含主副屏显示器 ID、窗口几何坐标、Popout 窗口位置与 Dockview 分割树 JSON），异常屏幕断开时自动安全回笼到主屏可见区域。

---

## D4｜Win11 外壳规范 × 生产区双层材质隔离与 3+1 皮肤（Q3=A2，Q11=默认 `studio`）

### 4.1 融合无边框标题栏与系统特性

- 主窗口及独立 Popout 工具窗采用 `frame: false` / `titleBarStyle: 'hidden'` + `titleBarOverlay`（高 `38px`）。
- 仅在左上角保留应用标识 + 当前工作区/项目上下文 + 全局搜索触发条 + 右侧控制区（**皮肤总按钮**、任务中心/队列胶囊、系统设置齿轮），**严格避让右上角 Windows 系统 `titleBarOverlay`（最小化/最大化/关闭，约 138px 宽）**。
- 原生保留 Win11 悬停最大化按钮弹出 **Snap Layouts** 分屏网格的能力；窗口边缘拖拽缩放、双击标题栏最大化、Win+方向键贴靠全部原生生效。
- 切换任何皮肤或系统深浅变更时，主进程**同步更新 `win.setTitleBarOverlay({ color, symbolColor })`、`win.setBackgroundColor()` 与 `win.setBackgroundMaterial()`**，彻底根治浅色模式下标题栏仍黑的缺陷。

### 4.2 双层材质隔离红线

| 层级 | 覆盖区域 | 材质与空间规范 |
|---|---|---|
| **外壳层（Win11 Shell）** | 融合标题栏、导航轨、系统菜单、右键上下文菜单、命令面板、设置页（`styles__card`）、确认对话框、Toast 通知 | 贴合 Win11 Fluent 规范：允许系统级 `mica` 背景（可在设置中关闭）、4px/6px/8px 嵌套圆角、`1px` 半透明内描边、120–160ms 克制进出场动画 |
| **生产层（Pro Workspace）** | 视频预览画布、可缩放时间轴、音频波形轨、字幕逐行表格、总结双栏/校对正文、参数检视器、导出队列明细 | **硬禁毛玻璃（`backdrop-filter: none`）与大留白**：100% 纯不透明实色表面、`1px` 锐利边框、高信息密度、`0ms` 即时响应操作、严格无色偏（尤其在 `studio` 皮肤下） |

### 4.3 3+1 皮肤系统与 Token 基准色板

顶栏右上角收口为**单一主题总按钮（显示当前皮肤图标与名称）+ 弹出菜单**：`演播室灰（Studio，首次默认）` · `深色工业（Ark）` · `浅色纸感（Exhibition）` · `跟随系统（System，暗色映射 Studio / 浅色映射 Exhibition）`。

三套显式皮肤的核心 Token 色板（所有文本对比度实测须满足 WCAG AA ≥ 4.5:1，除 `tokens.css` / `tokens.ts` 真源外**全仓前端禁止任何硬编码色值**）：

| Token | `studio`（演播室中性灰 · **默认**） | `ark`（暗影酸绿 · 高对比） | `exhibition`（浅色纸感） | 用途 |
|---|---|---|---|---|
| `--bg` | `#161617` | `#090A0B` | `#F7F7F5` | 应用主底色 / 标题栏 |
| `--panel` | `#1E1E20` | `#111315` | `#FFFFFF` | 面板 / 卡片 / 顶栏 |
| `--panel-2` | `#262629` | `#181B1E` | `#F2F2EE` | 输入框 / 表头 / 悬停表面 |
| `--panel-3` | `#2F2F33` | `#202428` | `#E8E8E3` | 激活态块 / 滑块轨道 |
| `--line` | `rgba(255,255,255,.11)` | `rgba(255,255,255,.11)` | `rgba(0,0,0,.12)` | 1px 锐利分割边线 |
| `--text` | `#EBEBED` | `#F2F4F3` | `#141716` | 主文本 |
| `--text-2` | `#C2C2C7` | `#C5CDC9` | `#333A37` | 次主文本 |
| `--muted` | `#9A9AA1` | `#929B97` | `#56605C` | 辅助说明 |
| `--dim` | `#9898A0` | `#828D88` | `#5F6965` | 占位符 / 表头弱字（≥4.5:1） |
| `--accent` | `#5B9BD5`（低饱和演播蓝，零色偏干扰） | `#CFE83E`（酸绿） | `#485E00`（深橄榄） | 主强调填充 / 播放头 |
| `--on-accent` | `#0B0D10` | `#090A08` | `#FFFFFF` | 主按钮内文字 |
| `--ember` | `#F0883E` | `#FF7A45` | `#C4186F` | 警告 / 待处理 / 代理生成中 |
| `--danger` | `#F46060` | `#FF7070` | `#B42318` | 危险操作 / 硬件报错 |
| `--ok` | `#46B87A` | `#CFE83E` | `#2E7D32` | 缓存就绪 / 导出完成 |

> **M1 对比度修订**：D4.3 原始 `--muted` / `--dim` 的 studio、ark、exhibition 值在 `panel-3` 等表面低于 4.5:1；M1 QA 全矩阵检查按 WCAG AA 门禁上调为表中现值（studio `--muted #9A9AA1`、`--dim #9898A0`；ark `--dim #828D88`；exhibition `--dim #5F6965`），不改变色相方向。

> **关键向后兼容契约**：`bili_scribe/config.py` 的 `SKIN_KEYS` 仅允许 `ark | exhibition`，**严禁将 `studio` 或 `system` 写入共享 `config.yaml`**。新桌面皮肤偏好（`studio / ark / exhibition / system`）一律持久化至同目录 `workbench.json` 的 `desktop.skin` 字段；回写 `config.yaml` 时将 `studio` 安全投影为 `ark`、`system` 按当前解析值投影，确保 `bili_scribe` 永不报 `ValueError`。

---

## D5｜控件、光标、主次分级、动效与像素对齐规范

1. **全站替换原生 `<select>`（解决图 5）**：封装统一 Radix UI `Select` / `Combobox` 组件，严格跟随当前皮肤 Token、支持键盘上下导航与输入筛选，下拉选项强制 `cursor: pointer`，悬停高亮对比度清晰。
2. **全站语义光标契约**：
   - 可点击按钮 / Tab / 下拉选项 / 链接项：`cursor: pointer`；
   - 禁用控件：`cursor: not-allowed`；
   - 分割线横向/纵向缩放：`cursor: col-resize` / `cursor: row-resize`；
   - 时间轴出入点把手 / 浮窗左右边缩放：`cursor: ew-resize`；
   - 浮窗标题栏 / 面板 Tab 拖拽：`cursor: grab` / 拖拽中 `cursor: grabbing`；
   - Scrubby Slider 数值标签：`cursor: ew-resize`；
   - 文本输入 / 可编辑字幕单元格 / 时间码直输：`cursor: text`。
3. **按钮主次分级（解决图 4）与图 1~3 现存瑕疵清零**：
   - 任何单条工具栏/操作区 **最多只允许 1 个实底 Primary 主按钮**；高频主动作归组用 Secondary，低频/不可逆动作（如「回滚优化」「删除」）收拢至分隔线后或折叠菜单（More `···`），危险操作明确 `Danger` 轮廓。
   - **轻量总结输入行（图 3）**：标签简化为 `链接 / BV号`，placeholder 改为 `"粘贴 B站链接 / BV号，回车解析"`（零重复），右侧「解析」「选本地字幕…」与输入框统一 `32px` 高度并底边齐平。
   - **任务中心文案与按钮清理（图 1/2）**：所有任务状态全中文化（`succeeded` → `已完成`，`running` → `进行中`，`queued` → `排队中`，`failed` → `失败`，`canceled` → `已取消`）；进度 100% 且终态时展示耗时/产物摘要而非「优化中 108/108」；「跑一个演示任务」仅在 `--dev` 或设置开启「开发者调试入口」时出现，默认生产界面移除。
4. **动效预算**：
   - 工作区切换、折叠面板、Popover、浮窗出现采用 `120–160ms` `cubic-bezier(0.16, 1, 0.3, 1)` 轻位移（4–6px）+ 透明度渐变；
   - 播放控制、帧步进、时间线拖动、Scrubby 调参、右键菜单展开保持 `0ms` 即时响应；
   - 全局监听 `prefers-reduced-motion: reduce`，同时设置页提供「减弱动效」手动开关。
5. **全矢量像素对齐与 Per-Monitor DPI v2**：
   - 统一封装 `lucide-react` / Phosphor 风格 SVG 组件（MIT），严格整数 `viewBox`、`1.5px` 线宽、奇数像素线做 `+0.5` 半像素偏移对齐；
   - Electron 原生内置 Per-Monitor DPI v2，所有自定义 Canvas（时间轴、波形图、安全区辅助线、进度色条）实时监听 `window.devicePixelRatio` 跨屏变化并重算物理像素缓冲。

---

## D6｜副屏全屏净画预览（Clean Feed）

- 主进程通过 `screen.getAllDisplays()` 枚举所有显示器并实时响应 `display-added` / `display-removed` / `display-metrics-changed`。
- 切片台与字幕台播放器工具栏提供「副屏净画输出」下拉按钮（可指定副屏 2 / 3 或单屏下退化为 F11 全屏），启动一个无边框、置顶可选、纯视频+字幕+可选安全区遮罩的 **Clean Feed 独立 Electron 窗口**（隐藏一切 UI 铬条）。
- 主窗与 Clean Feed 窗口通过主进程高频状态广播同步播放状态、毫秒级 `currentTime`、字幕样式叠加与安全区开关，延迟控制在 ≤ 1 帧以内。

---

## D7｜Windows 键鼠生态、强右键、拖拽与三大快捷键方案（Q12）

1. **Keymap 引擎与三大方案切换**：
   - 默认启用 **`Premiere Pro` 方案**，内置一键切换 **`DaVinci Resolve`** 与 **`剪映（CapCut）`** 方案。
   - 支持单条命令双击重绑组合键、同上下文冲突标红预警、JSON 配置文件导出/导入与一键还原方案默认。
   - **焦点隔离铁律**：当焦点位于 `<input>`、`<textarea>`、`[contenteditable]` 或字幕文本内联编辑态时，自动屏蔽单字母快捷键（`Space`、`J`、`K`、`L`、`I`、`O`、`C`、`S`），仅放行 `Ctrl`/`Alt`/`Esc`/`F1~F12` 等系统组合键。
2. **全站强上下文右键菜单（Radix ContextMenu，遵循 Win11 菜单动效与快捷键提示）**：
   - **素材库**：打开所在工作区（字幕/总结/切片）、在资源管理器中显示、复制绝对路径、用系统默认播放器打开、生成/清理代理预览、归档、删除；
   - **字幕行**：在此行分割、与下一行合并、上/下插入字幕、设为主播/重点标记、AI 单句优化、删除（支持 `Ctrl+点击` 多选与 `Shift+点击` 连选批量右键）；
   - **时间轴与片段**：在播放头分割、设入点/出点、吸附当前句边界、删除片段、导出此片段、在资源管理器中定位源文件；
   - **任务中心 / 导出队列**：重试、软解重试、暂停/继续、取消、打开输出目录、复制错误详情。
3. **原生资源管理器拖拽直入（`webUtils.getPathForFile`）**：
   - 支持直接从 Windows 资源管理器拖入单个/多个视频、音频文件或整个文件夹到「素材库」「新建采集」「合并导出队列」「切片台媒体箱」；拖入 `.srt`/`.vtt`/`.ass` 字幕文件至「字幕台」或「总结台（轻量总结）」直接载入解析。
4. **全局命令面板与 Scrubby Sliders**：
   - `Ctrl+Shift+P` 呼出命令面板，模糊搜索全部操作、工作区、已入库项目与布局预设；
   - 所有数字输入/滑块参数支持按住标签左右拖拽调参（`Shift` 10× 粗调、`Alt` 0.1× 精调、双击恢复默认）。

---

## D8｜专业时间轴、底栏进度、缓存色条与系统级通知

1. **可缩放 NLE 级单轨波形时间轴**：
   - 顶层缩略全景导航条（Minimap）支持直接拖选可视窗口；
   - `Alt+滚轮` 以鼠标指针所在时间点为锚点无极放大/缩小（从整片全览缩放到毫秒级帧刻度，最高 1 帧 ≈ 6px）；`Ctrl+滚轮` 横向平移；`Shift+Z` 一键适配全片；
   - 顶部 **4px 缓存状态色条（Cache Bar）**：未缓存（灰）/ 代理或波形计算中（琥珀流动）/ 代理与波形双就绪（绿）/ 损坏或失败（红），让用户一眼看清就绪分段；
   - 支持 `J/K/L` 倍速倒放/暂停/快进（连续按 `L`/`J` 切 `1x/2x/4x`）、`I/O` 设出入点、左上角时间码支持鼠标点击直接键入 `HH:MM:SS:FF` 或毫秒跳转、独立磁吸开关（`S`/`N`）。
2. **底栏轻量进度与硬件状态条**：
   - 常驻 **实时进度条**（进行中显示活跃任务数、当前步骤、百分比、渲染/转录倍率如 `3.2x` 与剩余时间 ETA）；
   - 常驻 **异构硬件引擎徽章**：显示当前探测到的编码器与加速状态（`NVENC` / `AMF` / `QSV` / `CPU` + `CUDA 就绪/未装`），点击可快速打开硬件诊断/配置弹窗；
   - 常驻 **磁盘剩余空间**（点击刷新或定位素材根目录）。
3. **任务完成/失败三层提示机制 + 防睡眠**：
   - 主进程联动 Windows `setProgressBar(progress, { mode })`（正常绿、暂停黄、失败红、无任务清除）；
   - 窗口不在前台且关键长任务（转录/总结/批量导出）完成或失败时：触发 `win.flashFrame(true)`、发送 **Windows 原生 Toast 通知**（点击通知直接激活主窗并定位到对应项目/任务）、并播放可配置的**轻量化原生提示音**（提供「全部开启 / 仅后台时提醒 / 静音」三档设置）。
   - 任意转录/下载/导出队列活跃时自动持有一个 `powerSaveBlocker.start('prevent-app-suspension')` 阻止系统休眠，队列清空立即释放。

---

## D9｜可视化历史栈 + 崩溃一键恢复 + 导出队列与软解降级（Q9）

1. **Command Pattern 可视化历史记录栈**：
   - 统一抽象 `UndoableCommand`（`id`, `scope`: `subtitle | clip | merge`, `label`, `timestamp`, `undo()`, `redo()`）。
   - 支持最近 **100 步**持久化至当前项目工作区缓存；打开「历史记录」面板可直接看到每步中文动作名称、时间差与变更摘要，**点击任意历史节点非破坏性跨步回退/前进**（若此时新执行操作，则优雅截断其后的重做分支）。
2. **无感增量自动保存与崩溃一键恢复**：
   - 前端编辑防抖 2s + 最长每 10s 将活动项目 ID、未保存字幕/切片/合并草稿、播放头时间码、Dockview 布局与未完成队列指针，通过 Named Pipe 原子写入 `~/.video-workbench/recovery/session-recovery.json`（`.tmp` + `os.replace`）。
   - 正常关闭窗口时清除 `dirty` 标志；若检测到上次为异常退出（`dirty === true`），结合后端 `core/recovery.py` 修复结果，启动首屏弹出清晰恢复卡，支持 **「一键恢复上次全部现场」** 或 **「丢弃草稿全新进入」**。
3. **独立导出队列与硬件编码一键软解降级**：
   - 导出切片与合并任务统一进入后台有序队列（受 `heavy_concurrency` 护栏控制），支持单个暂停、恢复、优先级重排、取消、清除已完成。
   - **空间前置硬预检**：入队前按源片码率 × 时长估算输出体积，要求目标盘可用空间 ≥ `估算体积 × 1.5`，不足则拦截并标红提示具体缺少空间数与更换输出目录入口。
   - **FFmpeg 失败精准归因与一键软解降级**：后端解析 FFmpeg stderr，映射为结构化原因：
     - `HWENC_SESSION_LIMIT`（N 卡 NVENC 并发会话超限）
     - `HWENC_DRIVER_UNSUPPORTED`（驱动版本过旧或不支持当前色彩/分辨率）
     - `HWENC_OOM`（显存不足）
     - `DISK_FULL`（写入过程磁盘已满）
     - `UNSUPPORTED_FORMAT` / `FFMPEG_UNKNOWN`
   - 对所有 `HWENC_*` 错误，队列行直接提供两个高可见按钮：**「改用 CPU 软解（libx264）重试此项」** 与 **「后续全部降级软解」**，点击后即刻绕过硬编（等价注入 `force_software=True`）重跑任务，无需用户去设置页改全局配置或重建切片。

---

## D10｜双轨平滑迁移策略（Q8）

1. 全项目按 **`M0 → M1 → M2 → M3 → M4 → M5 → M6`** 七个独立里程碑严格串行推进。
2. 新桌面壳代码全部置于 `repo/desktop/`（独立的 Electron + Vite + React + TS 工程），**在 `M0~M5` 期间不删除现有 `video_workbench/desktop.py` 与 `video_workbench/web/`**，保证任意时刻旧版可立即启动与打包。
3. `M6` 完成全部业务页面、双轨打包整合（`electron-builder` + PyInstaller sidecar）及全量真窗/离线验收后，再切换默认交付入口并按退役清单归档旧前端资源。

---

## D11｜M2 IPC 增量冻结记录（2026-12-01）

> 触发：`desktop/shared/ipc-contract.ts` 头部要求「additive changes require an explicit decision record」；M2 新增 shell/clean-feed/power-save 桥接属于冻结契约的 additive 增量，先记录后审查。

### 11.1 新增范围（只增不删，不改既有方法语义）

`desktop/shared/ipc-contract.ts` 新增以下 M2 专属类型与桥接：

- `TitleBarTheme`、`TaskbarProgressMode`、`ShellNotificationRequest`、`ShellNotificationRecord`、`MockJobRequest`、`DisplayInfo`、`PowerSaveStatus`、`CleanFeedSyncState`、`CleanFeedOpenOptions`、`CleanFeedStatus`、`ShellWindowState`。
- `ShellBridge`：`setTitleBarTheme`、`setTaskbarProgress`、`flashFrame`、`notify`、`getWindowState`、`onWindowFocusChanged`、`onNativeThemeUpdated`、`onNotificationClick`、`getDisplays`、`onDisplaysChanged`、`mockJob`、`openCleanFeed`、`closeCleanFeed`、`syncCleanFeed?`。
- `CleanFeedBridge`：`open`、`close`、`sync`、`onSync`、`getStatus`。
- `PowerSaveBridge`：`getStatus`。
- `WbDesktopBridge` 增加 `cleanFeed` 与 `powerSave` 两个命名空间；既有 `rpc`、`onEvent`、`mediaUrl` 不变。
- `WbEventMap` 增加 `app.notification-click`、`app.sound`、`shell.native-theme`、`shell.displays-changed`；`app.toast` 只追加可选字段 `jobId`/`projectId`/`focus`。

### 11.2 兼容策略

- 所有新增方法均为可选能力：渲染层通过 `getDesktopShell()` / `getCleanFeedBridge()` 取得 `Partial<...>` 门面，旧 preload 缺少方法时静默降级，不抛错、不阻断旧窗口。
- 既有 IPC 通道名、参数顺序与返回结构不改；不删除、不改写 M1 已冻结的 `WbRpcMethod`/`WbEventMap` 条目。
- 新增事件只通过 `contextBridge` 白名单暴露；主进程仍保持 `contextIsolation:true`、`nodeIntegration:false`、`sandbox:true`、`webSecurity:true`，CSP `connect-src 'none'` 不放宽，零 TCP 端口。

### 11.3 冻结边界与后续

- 本增量只服务 M2 外壳与系统集成（标题栏、任务栏、Toast、Clean Feed、DPI、防睡眠）；M3 工作区/Dockview 的 IPC 不在本次冻结范围。
- M3 起若需修改本记录中的签名或语义，必须先追加新决策条目并重新跑 `npm run typecheck`、`npm run smoke` 与对应 E2E；不得以「兼容别名」名义静默改语义。
- 审查依据：`git diff --numstat -- desktop/shared/ipc-contract.ts`（M2 增量）+ `desktop/tests/evidence/M2/report.md`。

---

## D12｜M3 预埋落地与 IPC 增量冻结记录（2026-12-02）

> 触发：`desktop/shared/ipc-contract.ts` 头部要求「additive changes require an explicit decision record」；M3 的 Popout 独立 OS 副窗与断屏坐标回笼需要新增桥接与常量，先记录后审查。本记录**只新增，不修改、不删除** M0–M2 已冻结的任何类型、通道名与语义。

### 12.1 新增范围（additive only）

`desktop/shared/ipc-contract.ts` 新增以下 M3 专属类型与常量：

- 常量：`WB_POPOUT_MIN_WIDTH = 560`、`WB_POPOUT_MIN_HEIGHT = 440`、`WB_FLOATING_MIN_WIDTH = 560`、`WB_FLOATING_MIN_HEIGHT = 440`、`WB_MIN_VISIBLE_OVERLAP = 64`。
- 类型：`RectBounds`、`PopoutPanelId`（= `FloatingPanelId` 同源别名）、`PopoutOpenOptions`、`PopoutStatus`、`PopoutSyncState`、`ClampBoundsResult`、`PopoutBridge`、`LayoutBridge`。
- `WbDesktopBridge` 增加 `popout` 与 `layout` 两个命名空间；既有 `rpc`、`onEvent`、`mediaUrl`、`shell`、`cleanFeed`、`powerSave` 一律不变。
- 新增 IPC 通道（全部 `ipcMain.handle` / `ipcRenderer.invoke` 与既有通道同族命名）：`wb:popout:open`、`wb:popout:close`、`wb:popout:status`、`wb:popout:sync`、`wb:popout:theme`；主进程 → 渲染进程推送通道 `wb:popout:sync`、`wb:popout:closed`；坐标回笼通道 `wb:layout:clamp-bounds`、`wb:layout:displays`。
- **不新增任何 RPC 方法**：M3 的布局持久化直接复用既有 `app.desktop_prefs.get` / `app.desktop_prefs.put`（`active_layout: string` 与 `saved_layouts: dict[]` 在 `video_workbench/config.py` 已存在并带校验），**M3 后端零改动**。

### 12.2 兼容策略

- 所有新增方法均为可选能力：渲染层沿用 M2 的 `getDesktopShell()` 风格门面，取到 `undefined` 时静默降级为「区内停靠」，不抛错、不阻断旧窗口。
- 既有 IPC 通道名、参数顺序与返回结构不改；M1/M2 冻结的 `WbRpcMethod` / `WbEventMap` 条目零删除、零改写。
- 主进程仍保持 `contextIsolation:true`、`nodeIntegration:false`、`sandbox:true`、`webSecurity:true`，CSP `connect-src 'none'` 不放宽，零 TCP/HTTP/WS 端口。
- Popout 窗口沿用 M2 的 38px 融合标题栏 + `setTitleBarOverlay` 皮肤同步，不新增第二套主题机制。

### 12.3 单一算法源（断屏坐标回笼）

- 回笼算法唯一实现落在 `desktop/electron/platform/bounds.ts`（纯函数，不 import `electron`，导出 `rectsOverlapAtLeast` 与 `clampBoundsToWorkArea`）。
- `desktop/electron/clean-feed.ts` 改为**从该模块导入**，删除自己那份 `rectsOverlapAtLeast` / `clampBoundsToDisplays` 实现，杜绝两套逻辑；Clean Feed 对外导出符号保持不变（M2 验收脚本与自检依赖它）。
- 渲染层不复制该算法：需要回笼时走 `layout.clampBounds` 由主进程权威计算。

### 12.4 冻结边界与后续

- 本增量只服务 M3 工作区拓扑、Dockview 面板与三态浮窗；M4（Keymap/右键/拖拽/命令面板）与 M5（时间轴/恢复/导出队列实体）的 IPC 不在本次冻结范围。
- M4 起若需修改本记录中的签名或语义，必须先追加新决策条目并重跑 `npm run typecheck`、`npm run smoke` 与对应 E2E；不得以「兼容别名」名义静默改语义。
- 审查依据：`git diff --numstat -- desktop/shared/ipc-contract.ts desktop/electron/preload.ts`（M3 增量）+ `desktop/tests/evidence/M3/report.md`。

### 12.5 纯类型条目补充（渲染层开工后追加）

顶栏「当前激活项目」与合并导出工作区要读真实后端，但 `WbRpcMethodMap` 里缺两条**早已在 `video_workbench/app/service.py` 注册**的方法。M3 只补类型条目，**不新增任何后端 RPC、不改 sidecar**：

- `"library.list"`：`params` 为 `{ query?, limit?, offset?, stage?, sort?, include_archived?, collection?, group? }`，`result` 为 `{ items, total, limit, offset, facets, stage_labels, archived_total }`。
- `"nle.info"`：`params: undefined`，`result` 为 `{ channels: { key, label, note, ready }[], apps }`。

判据：`grep -n 'r.add("library.list"\|r.add("nle.info"' video_workbench/app/service.py` 必须命中，且 `git diff --numstat -- video_workbench/` 为空。

## D13｜M3 实现期决策（2026-12-02）

M3 实施过程中必须拍板、且会影响后续阶段的六件事。前四条是产品行为，后两条是测试与适配口径。

### 13.1 路由：`#/` 归工作台，陈列页只留显式 hash

- **决定**：`AppRoute` 四值 `workbench | showcase | clean-feed | popout`，无 hash 与 `#/` 一律进工作台；设计系统陈列页退到显式 `#/showcase`。**不做 `--dev` 门**。
- **理由**：`--dev` 门要求主进程读 argv 并经 IPC 告诉渲染层，等于为「藏起一个已不在默认路径上的页面」新增一条通道，而 `connect-src 'none'` 与零端口约束下每一条通道都要单独论证。显式 hash 已经满足「不再默认暴露给用户」这个真实目标。
- **代价**：任何人只要知道 `#/showcase` 就能打开它。可接受——它不含真实数据，也不写任何配置。
- **判据**：`npm run smoke` 的 `appShellRendered` 仍须为 true（该检查显式打开 `#/showcase` 跑 RPC 往返）。

### 13.2 窄窗让位：≤1180px 隐藏品牌文字

- **决定**：`@media (max-width: 1180px)` 下 `.wb-topbar__brand > span` 不显示（保留图标）、`.wb-project__trigger` 收到 240px、皮肤菜单 `white-space: nowrap`。
- **理由**：7 个阶段 tab 的自然宽度约 451px。1100×720（产品允许的窗口尺寸，主窗 `minWidth: 900`）下阶段轨可用只有 416–435px，缺口 16–35px。删掉 tab 的 01–07 序号已省下约 180px，但仍在 1100 差 1–5px；让出品牌文字（约 99px）后 rail 稳定 451/451。
- **否决的两种做法**：① 阶段轨 `overflow:hidden` 裁掉最后 1–2 个 tab（主导航不可见）；② 让 tab `flex:0 1 auto` + ellipsis 压字（7 个标签全变成「新建采…」，可读性更差）。tab 的 ellipsis 只作兜底，不在 1100 触发。
- **判据**：`desktop/e2e/m3/run.mjs` 的「每个阶段 tab 文字未被自身裁切」量**内层 `.wb-stage-tab__label`**（外层 button 有 ellipsis，`scrollWidth` 恒不溢出，量外层会得到恒真的假绿）。

### 13.3 应用布局预设 = 重放当前阶段的 Dockview 分割树

- **决定**：`WorkspaceDock` 新增 `applyToken`；`WorkbenchShell.applyPreset` 递增 token，`WorkspaceDock` 的 effect 里 `api.clear()` + `fromJSON`（JSON 坏了回落默认分割），重放期间用 `restoringRef` 挂起 120ms 去抖回写。
- **理由**：原先只在挂载时 `fromJSON` 一次，点「应用布局」后当前阶段的树不变（要切走再切回才生效），而且此后任何拖动都会把**旧树**经 `onDidLayoutChange` 写回预设——「应用/覆盖」语义因此不闭环。
- **代价**：应用预设会重置当前阶段的手工分割。这是预设的语义（预设里 `workspaces` 存的就是那一套树），不是副作用。
- **判据**：`e2e/m3/run.mjs` 的「应用预设会重放当前阶段的 Dockview 分割树」。

### 13.4 覆盖布局与删除/重命名共用同一道 store 守卫

- **决定**：`handleOverwrite` 先调 `assertWritable(presets, activeId)`，不再自己判 `active.readonly`。
- **理由**：守卫只活在 UI 一处时，任何绕过 UI 的调用路径（脚本、将来的命令面板）都能覆盖出厂预设。三套出厂预设「只读」是规格，必须在 UI 与 store 两处都成立。

### 13.5 停靠态分类 Tab 换行，浮动态不变

- **决定**：`.wb-panel-dock .wb-tabs { flex-wrap: wrap; height: auto; min-height: 28px; overflow: hidden }`。
- **理由**：停靠态面板固定 340px 宽，9 个分类一行放不下，原来靠横向滚动，末位被裁成「系」，看不出还有内容。
- **边界**：浮动态（`.wb-float`）不套 `.wb-panel-dock`，外框尺寸仍由内联 style 唯一决定，9 个 Tab 切换时 `width/height` 严格恒等这条不受影响。

### 13.6 smoke 脚本适配路由变更（测试脚本，不是产品缺陷）

- **决定**：`smoke-runner.ts:captureAppShell` 改 `loadFile(indexHtml, { hash: "/showcase" })`。
- **理由**：该检查验的是「渲染端 → 主进程 → sidecar → 渲染端」的 RPC 往返，载荷（`[data-testid="rpc-button"]`、`.facts--backend`）住在陈列页上；D13.1 之后无 hash 的入口是工作台，断言会红在「页面换了」而不是「RPC 断了」。
- **口径**：这条不许记成产品缺陷。产品侧没有退化——同一轮 `npm run smoke` 的 `noTcpListeners`、`m2ShellBridge`、`unauthorized403` 全部仍为 true。

---

## D14｜M4 键鼠/平台/拖拽 IPC 增量冻结记录（2026-12-03）

> 触发：`desktop/shared/ipc-contract.ts` 头部要求「additive changes require an explicit decision record」；M4（Windows 键鼠生态）需要后端拖拽探测 RPC 与 OS 平台动作桥，先把契约冻下来再并行施工。本记录**只新增，不修改、不删除** M0–M3 已冻结的任何类型、通道名与语义；D7（键鼠生态规格）与预埋 4（平台适配边界）是本记录的上游依据。

### 14.1 后端 RPC：`fs.probe_drop`（唯一新增通道）

- **注册点**：`video_workbench/app/service.py:_register_rpc`，唯一实现落在 `video_workbench/core/importer.py:probe_drop`。既有 131+ 条 RPC 的签名与返回体**零改动**。
- **参数**：`{ "paths": string[] }`。允许混合传单个文件与目录，允许不存在/不可读路径。
- **返回（`FsProbeDropResult` 形状，`ipc-contract.ts` 已预置同名类型，本次只冻结语义）**：

  ```ts
  {
    files: Array<{ path: string; name: string; kind: "video" | "audio" | "subtitle" | "image" | "other"; size: number }>;
    rejected: Array<{ path: string; reason: string }>;
  }
  ```

- **语义冻结**：
  1. 目录**递归展开**；`path` 一律输出 `Path.resolve()` 后的绝对规范路径（Windows 下为正斜杠或反斜杠均可，前端展示必须走 `desktop/shared/path-utils.ts`）。
  2. 分类依据扩展名（大小写不敏感）：`video` 复用 `core/probe.py:VIDEO_EXTS`，`subtitle` 复用 `SUBTITLE_EXTS`（`.srt/.ass/.ssa/.vtt`），音频/图片各自独立元组。分类元组**只认 `core/probe.py` 单一定义**，`importer.py` 与 `ipc-contract.ts` 不得各写一份。
  3. **防爆上限**：目录递归有最大深度与最大条目数保护，触顶时提前终止并把**被截断的根路径**记进 `rejected`（`reason` 说明是深度或条目上限），不静默丢弃。
  4. **容忍缺失**：路径不存在 / 不是文件也不是目录 / 读取失败，一律进 `rejected` 并带 `reason`，**不抛 RPC 错误**。「拖了一半被删掉」是正常用户场景，不是异常。
  5. 本 RPC **只读**：不写库、不建目录、不搬文件，可重复调用且幂等。
- **前端消费口径**：拖拽路径经 `webUtils.getPathForFile` 提取后交给本 RPC，再按目标阶段过滤（视频/音频入素材库与采集，字幕入字幕台与轻量总结）。前端不自行判断扩展名类别，以免与后端两套口径。

### 14.2 `ShellBridge` 可选 OS 平台方法（additive，全部 optional）

`ShellBridge` 新增三个**可选**方法与一个只读文件桥：

| 成员 | 签名 | 语义 |
|---|---|---|
| `revealInFileManager` | `?(absPath: string) => Promise<{ ok: boolean }>` | 资源管理器定位（`shell.showItemInFolder`）。**先校验**绝对路径且存在，否则 `ok:false`，不抛错。 |
| `openPath` | `?(absPath: string) => Promise<{ ok: boolean; error?: string }>` | 系统默认程序打开（`shell.openPath`）。同上校验先行。 |
| `copyText` | `?(text: string) => Promise<{ ok: boolean }>` | 经 Electron `clipboard.writeText` 写剪贴板。 |
| `getPathForFile` | `?(file: File) => string` | 经 Electron `webUtils.getPathForFile(file)` 取本地绝对路径，**只取路径**，不返回 Node `fs`/`path` 能力，不暴露任意读写。 |

- 全部为 optional，渲染层沿用 M2 的 `getDesktopShell()` 门面：取到 `undefined` 即静默降级（菜单项隐藏或禁用），不抛错、不阻断旧窗口。
- 通道命名与既有族一致：`wb:shell:reveal-in-file-manager`、`wb:shell:open-path`、`wb:shell:copy-text`；`getPathForFile` 走 preload 内同步调用，**不新增 IPC 通道**（`webUtils` 在 preload 可用，路径提取无需往返主进程）。
- **平台分支唯一出口**：`process.platform === "win32"` 只允许出现在 `desktop/electron/platform/**`。`desktop/src/**` 与主进程业务层（`shell-ipc.ts`、`main.ts` 等）只调语义方法 `revealInFileManager` / `openWithSystemDefault` / `copyTextToClipboard`，不判平台名（预埋 4）。

### 14.3 不变量复核（本轮不放松任何一条）

- `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`、`webSecurity: true` 四个窗口（主窗 / Popout / Clean Feed / smoke）全部保持原值，**不改一行**。
- CSP `connect-src 'none'` 不放宽；零 TCP/HTTP/WS 端口不变；不因拖拽功能新增任何网络面。
- preload 仍只经 `contextBridge.exposeInMainWorld` 白名单暴露；`getPathForFile` 只接受渲染层传入的 `File` 句柄，不接受字符串路径猜测。
- 拖拽/右键里的路径展示与折叠**一律**调用 `desktop/shared/path-utils.ts`，禁止 `.split("\\")`、`+ "\\"` 或盘符正则（预埋 3）。

### 14.4 新增依赖

- `@radix-ui/react-context-menu`（**MIT**，与既有 `@radix-ui/react-*` 同族）。写入 `desktop/package.json` 与 `package-lock.json`；装前核验 license 为 MIT，零 GPL/AGPL，符合 D2 与 `AGENTS.md` §7.1 第 4 条。

### 14.5 冻结边界与后续

- 本增量只服务 M4 第一波（后端 `fs.probe_drop` + Electron 平台适配器/拖拽路径桥 + 右键菜单依赖）。Keymap 引擎、命令面板、Scrubby、全站右键菜单实体属于 `pro-editor-timeline-implementer` 的 M4-3~M4-5，**不在本次冻结范围**（它们不新增 RPC，只消费本记录与 D7）。
- M5 起若需修改本记录中的签名或语义，必须先追加新决策条目并重跑 `npm run typecheck`、`npm run smoke` 与对应 E2E；不得以「兼容别名」名义静默改语义。
- 审查依据：`git diff --numstat -- desktop/shared/ipc-contract.ts desktop/electron/preload.ts desktop/electron/shell-ipc.ts desktop/electron/platform/` 与 `git diff --numstat -- video_workbench/core/importer.py video_workbench/app/service.py`（M4 增量）+ `desktop/tests/evidence/M4/report.md`。
- 施工纪律：本轮团队成员与队长**严禁 `git commit` / `git push`**，所有改动留在工作区等独立审查。

---

## D15｜M5 专业剪辑核心 RPC 与事件冻结记录（2026-12-04）

> 触发：`desktop/shared/ipc-contract.ts` 头部要求「additive changes require an explicit decision record」；M5（专业剪辑核心）需要 Proxy 代理、硬件摘要、会话恢复、导出队列四族通道。开工前逐条只读核实：**11 条 M5 RPC 与 `media.proxy.status` 事件已在 `ipc-contract.ts:211-221` 与 `:284` 预置**，本轮**不新增任何 RPC、不改既有签名**，只冻结语义并补两处 additive。本记录**只新增，不修改、不删除** M0–M4 已冻结的类型、通道名与语义；上游依据为 D1.2、D8、D9 与 `docs/plan-desktop-pro-redesign.md` §3.2 / §3.3 / §3.7。

### 15.1 冻结结论（先冻后写）

| 项 | 结论 |
|---|---|
| RPC 条数 | 11 条，与 `plan` §3.3 清单逐条对齐，**已预置，签名零改动** |
| 事件 | `media.proxy.status` 已预置；**新增 1 条** `export.queue.updated`（本轮唯一 additive 事件） |
| 类型 | `HardwareSummary` / `MediaProxyStatus` / `RecoveryEnvelope` / `ExportQueueItem` 四型已预置；`ExportQueueItem` **新增 1 个 optional 字段** |
| M0–M4 既有通道 | 签名与返回体**零改动**，`tests/wb/rpc_baseline.txt` 既有条目不变 |
| 写者 | `desktop/shared/ipc-contract.ts` 本轮**只由 `backend-sidecar-implementer` 一处写**，且只允许落 15.2 / 15.3 两项 |

### 15.2 唯一 additive 事件：`export.queue.updated`

```ts
"export.queue.updated": ExportQueueItem[];
```

- **语义**：导出队列**任何**状态变更（入队 / 开始 / 进度 / 暂停 / 恢复 / 取消 / 完成 / 失败 / 软解重试 / 上下移 / 清完成）后，广播**当前完整队列快照**（不是增量 diff）。
- **理由**：`ExportQueuePanel` 需要实时进度与失败归因；无此事件只能轮询，违反 `AGENTS.md` §7.1 的「事件驱动优先」不变量。快照式载荷让前端可无条件幂等覆盖本地状态，不需要做序列号对齐。
- **约束**：该事件**只广播、不可反向调用**；渲染层不得依赖事件到达顺序推导状态，一律以最后一次快照为准。首帧仍必须主动调一次 `export.queue.list` 建初值。

### 15.3 唯一 additive 字段：`ExportQueueItem.force_software?`

```ts
export interface ExportQueueItem {
  // ...既有 11 个字段原样不动...
  /** M5 additive：该条目已降级为 CPU 软解（libx264）重跑。 */
  force_software?: boolean;
}
```

- **理由**：`export.queue.retry_software` 之后前端要能区分「本来就走 CPU」与「因硬编失败被降级」，据此显示降级标记并隐藏重复的软解按钮。
- **是否展示软解按钮由 `error_code` 前缀判定**（`HWENC_` 才展示，`DISK_FULL` / `UNSUPPORTED_FORMAT` / `FFMPEG_UNKNOWN` 不展示），**不新增** `retry_available` 冗余字段。

### 15.4 `export.queue.enqueue` 入队项形状冻结

契约里 `params.items` 是 `JsonObject[]`（有意留松），语义在此冻死，后端按此校验，前端按此构造：

```ts
{
  project_id: string;        // 必填，活动项目 ID
  title: string;             // 必填，面板展示标题
  output_path: string;       // 必填，绝对路径；后端不得改写为用户真实目录
  duration_sec?: number;     // 选填，用于 estimate_output_bytes
  bitrate_bps?: number;      // 选填，缺省走导出预设
  params?: JsonObject;       // 选填，透传给既有导出命令构建器
}
```

- 缺 `project_id` / `title` / `output_path` 任一项 → 结构化 `VALIDATION` 错误，**整批不入队**（不做部分入队）。
- 入队时逐条做 1.5× 磁盘硬预检（`check_disk_headroom`）：不足则该条以 `status="failed"` + `error_code="DISK_FULL"` 入队并携带缺口字节数，**其余条目正常入队**——用户需要看见是「哪一条」缺空间，而不是整批静默失败。

### 15.5 逐条语义冻结

**`system.hardware.summary`**：`{ encoder_active, encoders_available, cuda_ready, cuda_reason, gpu_name, cpu_threads, heavy_concurrency, disk_free_bytes }`，形状与 `HardwareSummary` 逐字一致。只读、幂等、**不得引入慢阻塞**（复用既有编码器/CUDA/并发/磁盘探测结果，不现场跑长探测）。`disk_free_bytes` 取不到时返回 `null`，不返回 0 冒充。

**`media.proxy.status`**（RPC + 事件同名）：`{ project_id, status: none|queued|building|ready|error, progress: 0..100, proxy_path, codec, reason }`。`status="ready"` 时 `proxy_path` 必非空；`status="error"` 时 `reason` 必非空。**任何状态下 `proxy_path` 都不得等于原始母版路径**（导出严格绑定母版，代理只服务预览）。

**`media.proxy.ensure` / `media.proxy.clear`**：`ensure` 返回 `{ job_id }` 后立即广播一次 `queued`；重复调用幂等（已在 `building`/`ready` 直接返回既有 `job_id`/`ready`，不重复编码）。`clear` 只删 `<cache_root>/proxies/` 下产物，返回 `{ removed: number }`，**不碰源文件**。

**`workspace.recovery.get/save/clear`**：`RecoveryEnvelope = { dirty, snapshot: JsonObject|null, saved_at?: string }`。落盘路径由当前 service 的 `data_dir` 解析出 `<data_dir>/recovery/session-recovery.json`，**严禁硬编码 `~/.video-workbench/`**——隔离配置目录下必须写进隔离目录。写入一律 `.tmp` + `os.replace` 原子替换。`clear` 置 `dirty=false, snapshot=null`，文件保留（便于排查），不删文件。

**`export.queue.control`**：`action` 六选一 `pause|resume|cancel|up|down|clear_done`，一律返回 `{ ok: true }`；对不存在或终态条目为**幂等空操作**，不抛错。`up`/`down` 在队列边界处为幂等空操作。每次控制后广播 `export.queue.updated`。

**`export.queue.retry_software`**：`{ id, apply_all_pending?: boolean }` → `{ retried: number }`。单条模式把该条目标记为 `force_software=true`、清空 `error_code/error_message`、重置 `progress=0`、重新排到队尾运行；`apply_all_pending=true` 时把**当前所有 `status="failed"` 且 `error_code` 以 `HWENC_` 开头**的条目一并降级重排。`DISK_FULL` / `UNSUPPORTED_FORMAT` / `FFMPEG_UNKNOWN` **不可**软解，传单条时返回 `retried: 0` 且不抛错。

### 15.6 i18n 错误码注册表（M5 冻结清单）

`desktop/src/i18n/zh-CN.ts` 必须把下列 7 个键注册为强类型 `I18nKey`，前端一律经 `resolveRpcError(...)` 消费，**不得在 TSX 里内联中文错误文案**：

| 键 | 状态 | 是否给软解按钮 |
|---|---|---|
| `err.HWENC_OOM` | 新增 | 是 |
| `err.HWENC_DRIVER_UNSUPPORTED` | 新增 | 是 |
| `err.HWENC_SESSION_LIMIT` | 新增 | 是 |
| `err.HWENC_FAILED` | 新增 | 是 |
| `err.DISK_FULL` | **已存在（zh-CN.ts:338）**，复用不改 | 否 |
| `err.UNSUPPORTED_FORMAT` | 新增 | 否 |
| `err.FFMPEG_UNKNOWN` | 新增 | 否 |

### 15.7 不变量复核（本轮不放松任何一条）

- `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`、`webSecurity: true` 四个窗口全部保持原值，**不改一行**。
- CSP `connect-src 'none'` 不放宽；零 TCP/HTTP/WS 端口不变；Proxy 与导出队列**不新增任何网络面**。
- preload 仍只经 `contextBridge.exposeInMainWorld` 白名单暴露；本轮不新增 preload 成员。
- 路径展示与折叠一律走 `desktop/shared/path-utils.ts`，禁止 `.split("\\")`、`+ "\\"` 或盘符正则（预埋 3）。
- Proxy 与导出队列的一切落盘路径按 service 的 `config` / `cache_root` / `data_dir` 解析，**严禁污染用户真实 `~/.video-workbench/`**。

### 15.8 冻结边界与后续

- 本记录只服务 M5（M5-0 ~ M5-4）。M6 的 7 大业务页表单与双轨打包脚本**不在冻结范围**。
- M5 施工期间若发现签名不足，**只能由队长追加 D15.x 修订条目**，并由 `backend-sidecar-implementer` 在 `ipc-contract.ts` 单点落地；不得以「兼容别名」名义静默改语义。
- 审查依据：`git diff --numstat -- desktop/shared/ipc-contract.ts desktop/src/i18n/ video_workbench/core/proxy.py video_workbench/core/ffmpeg_errors.py video_workbench/app/service.py` + `desktop/tests/evidence/M5/report.md`。
- 施工纪律：本轮队长与全部子智能体**严禁 `git add` / `git commit` / `git push`**，所有改动留在工作区等独立审查签 `APPROVED`。

### 15.9 D15-amend-1：`export.queue.change_output`（2026-12-04）

> 触发：`ExportQueuePanel` 的「更换输出目录」需要保留原条目的编码参数。前端只拿得到 `export.queue.list` 的 `item_view()`，而 `item_view()` 按 §15.4 有意不外露 `params`；纯前端无法重建任务。故在既有 11 条 M5 RPC 与两条更早 additive 之外，再追加一条 **additive RPC**，**不改任何既有签名**。

```ts
"export.queue.change_output": {
  params: { item_id: string; output_path: string };
  result: { id: string };
};
```

- **后端入口**：`ExportQueue.change_output(item_id, output_path)`。它只从 `raw(item_id)` 读内部字段，先复制原条目的 `project_id` / `title` / `params` / `encoder` / `force_software`，再以新 `output_path` 追加一条 `status="queued"` 的新条目；新条目沿用原条目的 `duration_sec` / `bitrate_bps`，`estimated_bytes` 由 `estimate_output_bytes(duration_sec, bitrate_bps)` 重算（源条目无时长时回退到源 `estimated_bytes`，最后回退一秒下限），**保证 > 0**。
- **原条目语义**：新条目成功入队后，`queued` / `paused` 的原条目置为 `canceled` 并清进度；`running` 的原条目保留 `running`，等正在跑的 ffmpeg 由任务系统收尾（不冒充已取消），其 `finally` 再次 pump 后才启动新条目；`done` / `failed` / `canceled` 原样保留作历史。
- **返回值**：`{ id: string }` 为新建条目 id；前端无需自己猜队列顺序，随后以 `export.queue.updated` 快照或重新 `list` 为准。
- **错误**：未知 `item_id` → `NOT_FOUND`；空白 `output_path` → `VALIDATION`。两项都不改变现有队列。
- **不变量**：仍只广播 `export.queue.updated` 一条事件；`ExportQueueItem` 的 11 个公开字段与 `force_software?` 不变；`params` / `duration_sec` / `bitrate_bps` 继续只留内部，**不进入 `item_view()`**；不新增网络面、不写 `desktop/src`（前端接线另卡）。
- **基线**：`tests/wb/rpc_baseline.txt` 145 → **146**，`tests/wb/test_sidecar_pipe.py` 的三处字面量与双向严格断言同步为 146。

---

## D16｜M6 业务页迁移纯类型契约与双轨打包边界记录（2026-12-05）

> 触发：`desktop/shared/ipc-contract.ts` 头部要求「additive changes require an explicit decision record」；M6 的 7 大业务工作区与设置页要消费既有后端 RPC，但 `WbRpcMethodMap` 只覆盖到 M5 为止的部分方法。本记录**先冻后写**：只允许纯类型 additive，不新增任何后端 RPC、不改任何既有 M0–M5 签名、不改 `video_workbench/**` 的 Python 业务表/配置/NLE。上游依据：M6 任务书 §2、`docs/plan-desktop-pro-redesign.md` 第 4 章 M6、`docs/handoff-gemini-m3-m6-preburial.md` 预埋 5。

### 16.1 冻结范围（纯类型条目）

以下方法**均已**在 `video_workbench/app/service.py:_register_rpc` 与 `tests/wb/rpc_baseline.txt` 注册，M6 只把它们补进 `WbRpcMethodMap` 的 TypeScript 类型层：

| 业务域 | 既有 RPC 方法（补 TS 签名） |
|---|---|
| 采集/导入/任务 | `download.backends`、`download.resolve`、`download.start`、`import.local`、`job.list`、`job.get`、`job.cancel`、`job.retry`、`job.demo.submit` |
| 素材库 | `library.get`、`library.archive`、`library.delete_preview`、`library.delete_many` |
| 字幕台 | `subtitle.get`、`subtitle.save`、`subtitle.op`、`subtitle.split`、`subtitle.split.apply`、`subtitle.split.dismiss`、`subtitle.optimize`、`subtitle.optimize.apply`、`subtitle.optimize.dismiss`、`subtitle.rollback`、`subtitle.translate`、`subtitle.translation`、`subtitle.translation.apply`、`subtitle.export`、`audio.peaks`、`transcribe.start`、`transcribe.models`、`transcribe.hardware` |
| 总结台（双模式） | `summary.models`、`summary.start`、`summary.get`、`summary.versions`、`summary.refine`、`summary.restore`、`summary.roles`、`summary.light.probe`、`summary.light.prepare`、`summary.notes.stats` |
| 切片台 | `clip.analyze`、`clip.candidates`、`clip.update`、`clip.create`、`clip.delete`、`clip.export`、`clip.export.batch`、`clip.exports`、`clip.deliver` |
| 合并导出 | `merge.sources`、`merge.preflight`、`merge.start`、`merge.list` |
| 发布 | `publish.resolve_video`、`publish.preview`、`publish.note`、`publish.list`、`publish.get`、`publish.publish`、`publish.records`、`publish.regenerate`、`publish.delete` |
| 设置/系统 | `app.settings.get`、`app.settings.put`、`app.skin.set`、`app.diagnostics`、`llm.models`、`llm.test`、`fs.pick` |

**契约形状唯一真源**：每个方法的 params/result 以 `service.py` 的注册签名与参数 dataclass 为准逐项转写；后端返回自由结构（如 `JsonObject`）时 TS 侧保留 `JsonObject`，不臆造内部字段。**允许同族追加**：若页面实际调用的同族既有方法仍缺签名，可在本记录末尾追加 `### 16.1.1 实测补充清单` 逐条列名后补类型，仍属本冻结边界。

### 16.2 `nle.info` 的前向兼容可选字段（预埋 5）

`nle.info` 既有 result 只保证 `channels: { key, label, note, ready }[]` 与 `apps`；M6 前端按**可选增量**读取以下字段，后端当前不返回时不得报错：

- 顶层：`default_channel?: string`
- 单通道：`tier?: "recommended" | "fallback" | "legacy"`、`compat_status?: "verified" | "version_limited" | "experimental"`、`compat_code?: string`、`note_code?: string`、`note_params?: Record<string, string | number>`、`capabilities?: { timeline: boolean; subtitle_track: boolean; multi_clip: boolean; copy_media: boolean }`

**M6 前端默认行为**：通道排序强制 `otio → bundle → jianying`；默认选中 `default_channel ?? "otio"`；`compat_status === "version_limited"` 或旧后端兜底 `channel.key === "jianying"` 时展示兼容提示槽（颜色只读 `--ember` / `--line`，文案 `t(compat_code ?? "nle.jianying.v5_limit")`）；`clip.deliver` 调用必须显式传当前选中 `channel`。**不改 `video_workbench/core/nle.py` 与其默认参数。**

### 16.3 双轨打包边界

- 新增/修改：`desktop/electron-builder.yml`（appId `com.videoworkbench.desktop`、productName `VideoWorkbench`、`asar: true`、files 覆盖 `dist/**` / `dist-electron/**` / `assets/fonts/**`、`extraResources` 挂 sidecar 目录、Windows `nsis` + `dir` 双目标）；`desktop/package.json` 增补 `package:dir` 等命令（不破坏 `build` / `smoke` / `test:m2` / `typecheck`）；`desktop/.gitignore` 忽略 `release/` 与 `dist*`；`desktop/electron/main.ts` / `sidecar-client.ts` 在 `app.isPackaged` 时优先解析 `process.resourcesPath/sidecar/VideoWorkbenchSidecar.exe`，并支持环境变量覆盖 sidecar 可执行路径；新增 `scripts/accept_desktop_package.py`。
- **旧轨零破坏**：`video_workbench.spec`、`scripts/build_wb.py`、`scripts/accept_frozen_package.py`、`video_workbench/desktop.py` 默认 pywebview 入口与 `video_workbench/web/**` 不动。
- 安全不变量不变：四个窗口 `contextIsolation: true` / `nodeIntegration: false` / `sandbox: true` / `webSecurity: true`；CSP `connect-src 'none'`；零 TCP/HTTP/WS 监听；Win32 Job Object 防孤儿；打包产物不进仓库。

### 16.4 不变量与施工纪律

- 全仓 MIT，零 GPL/AGPL；MiSans 声明在 `THIRD_PARTY_NOTICES.md`、`LICENSE` 与「设置 → 关于」逐字保留。
- M6 期间队长与全部子智能体**严禁 `git add` / `git commit` / `git push`**；所有改动留工作区，待独立只读双阶段审查签 `APPROVED` 后由用户决定提交。
- 审查依据：`git diff --numstat -- desktop/shared/ipc-contract.ts desktop/electron desktop/package.json desktop/electron-builder.yml scripts/accept_desktop_package.py` + `desktop/tests/evidence/M6/gates.md`。

---

## D17｜Post-M6 用户实测缺陷清零与三批修复口径（2026-12-05）

> 触发：M6 收官后用户实测发现 CSS 断链、全屏布局、命令面板关闭、素材类型英文、合并导出宽高输入等问题。经用户拍板，Post-M6 分三批串行修复；本记录先冻结总口径与批次 1 边界，后续批次不得提前越界。

### 17.1 用户拍板的四项总口径

1. **1A（批次 2 执行）**：顶栏从 7 阶段收口为 **6 阶段**——`新建采集 · 素材库 · 字幕台 · 总结台 · 切片台 · 合并导出`；发布功能合回总结台内。
2. **2B（批次 2 执行）**：总结台移除手动弹幕大文本框，改为后端自动捕捉/缓存 B 站弹幕，前端只读展示与开关。
3. **3A + 总消耗（批次 2 执行）**：总结台历史版本（v1/v2）点击**只读切换查看**对应版本正文与该版 Token 消耗明细，另提供「恢复为当前版」按钮；同时展示**所有版本累计的总 Token 消耗明细**。
4. **分批节奏（三批确认制）**：严格按 **批次 1 → 用户确认并存档 → 批次 2 → 用户确认并存档 → 批次 3** 串行推进。每批完成后由独立审查签 `APPROVED`，经用户确认并完成 Git 存档后才进入下一批。

### 17.2 批次 1 的唯一范围

批次 1 只做以下六项，另加本 D17 决策记录：

- **B1-0**：追加本 D17 决策记录。
- **B1-1（#12 / #10 / #2）**：清零 `desktop/src/pages/*.tsx` 在 `desktop/src/styles/*.css` 中未定义的 38 个静态 CSS 类名；重建 `PageSection` / `Field` / `LoadingLine` 卡片与表单层级；修复新建采集「视频链接 + 画质」并排布局；拉开页面画布、卡片、表头、表格行与次级信息条的表面色阶；宽屏左右分栏撑满可用高度并独立滚动，单栏页设置合理最大宽度。
- **B1-2（#1）**：命令面板搜索栏最右侧增加鼠标可点击的关闭按钮（lucide `X`，`data-testid="palette-close"`，三皮肤适配）。
- **B1-3（#3）**：素材库「素材文件」类型全中文化，`assetKindLabel(kind)` 覆盖 `source/thumb/audio/subtitle/transcript/summary/export/proxy/danmaku/unknown`，详情页不再出现裸英文 `summary`。
- **B1-4（#7）**：修复 `ScrubbyNumberInput` 直输态把 `displayText`（如「跟随源片」）写入 `input.value` 的 Bug；`ArrowUp/ArrowDown` 微调同步更新 `draft`；数值框最小宽度 ≥ 88px；合并导出「宽度 / 高度」成对不拆散，`source` 显示「跟随源片」，点击可直接切 `custom`，并可通过输出规格切回 `source`。
- **批次 1 验收门禁**：CSS 未定义类名 0；`typecheck` / `build` / `test:m2` / M3–M6 单测与 `e2e/m6/run.mjs` 全 EXIT=0；`scripts/check_colors.py --root desktop/src` 0 命中；`desktop/e2e/m6/scan_preburial.py` PASS；真 Electron 1920×1080 全屏截图覆盖新建采集、素材库、合并导出、总结台、命令面板；1280×800 与 1100×720 三皮肤（studio / ark / exhibition）零回归、7 个阶段 Tab 零省略、零横向滚动；卡片 `backgroundColor !==` 画布底色且 `borderTopWidth === "1px"`。

### 17.3 批次 1 硬边界与施工纪律

- **严禁提前改动批次 2**（6 阶段收口、发布合回总结台、自动弹幕、版本只读切换与总 Token 消耗）或**批次 3**（视频预览播放器）。
- **严禁修改** `video_workbench/**`、`bili_scribe/**`、`desktop/electron/**`、`desktop/shared/ipc-contract.ts`。
- 队长与全部子智能体**严禁 `git add` / `git commit` / `git push`**；所有改动留在工作区，待独立只读审查签 `APPROVED` 后由用户确认再由外部主控存档。
- 批次 1 的实现、QA 与审查必须使用多智能体团队：`captain` 只写本决策档；`ui-layout-implementer` 与 `controls-bugfix-implementer` 按不重叠文件集并行；`qa-e2e-verifier` 只写测试与证据；`spec-and-visual-reviewer` 纯只读双阶段审查。每个文件同一时刻只有一个写者。


## D17.1｜批次 2 契约修订（6 阶段收口、只读版本查询、自动弹幕字段）

> 2026-12-05 批次 2 开工前冻结。父决策 D17；本修订只覆盖批次 2 契约，不改批次 3 边界。

1. **顶栏阶段 7→6**：`STAGES` 移除独立 `publish` Tab，保留 `#/publish` 路由兼容跳转至总结台发布区；旧布局/持久化数据中的 `publish` 安全回落 `summary`。原发布页能力整体并入总结台，发布相关 RPC 与数据表不动。
2. **`summary.get` 向后兼容扩展**：参数追加可选 `summary_id?: string`，只读查询指定版本正文与该版 `usage`；不改变数据库当前版本指针。返回追加 `current_id: string` 与 `danmaku: {available, count, cached, can_fetch, enabled, source, note}`。`summary.get` 本身不发起公网请求。
3. **`summary.start` 向后兼容扩展**：参数追加可选 `use_danmaku?: boolean`，缺省跟随 `cfg.collect.danmaku.enabled`；`false` 显式关闭；继续兼容旧 `danmaku?: string[]` 显式列表。
4. **RPC 基线 146 不变**：只扩展既有方法参数/返回字段，不新增或删除 RPC 方法名；`tests/wb/rpc_baseline.txt` 与 `test_sidecar_pipe.py` 双向断言保持不漂移。
5. **批次边界**：本批不做批次 3：不碰字幕台/切片台视频预览播放器与波形生成修复；不触碰 `video_workbench/web/**`、`bili_scribe/**`、`db.py`、`config.py`、`prompts/**`、`core/summary/{roles,summarizer}.py`、`notecache.py`、`nle.py`。

## D17.2｜批次 3 契约修订（双舞台嵌入式视频预览、wb-media 资产放行与长视频波形优化）

> 2026-12-06 批次 3 开工前冻结。父决策 D17；本修订只覆盖批次 3 契约。

1. **统一播放器**：新增 `<VideoPlayer>` 组件，嵌入字幕台（#6）与切片台（#9）；全部播放经 `window.wbDesktop.mediaUrl(absPath)` 走 `wb-media://local?path=...` 的 206 Range，绝不新增本地 HTTP/TCP 端口，CSP `connect-src 'none'` 不变。
2. **代理优先、原片兜底**：播放器读取 `media.proxy.status` 并订阅同事件；`status === "ready"` 时优先播放代理并允许手动切换「代理 / 原片」，其余状态直接播放原片、不阻塞出画；无代理且有原片时提供「生成代理」触发 `media.proxy.ensure`。代理与源片均只作为 `wb-media://` 的显式放行文件，不扩大 `media-protocol.ts` 的 `isAllowed` 边界。
3. **Electron 白名单补全**：`shell-ipc.ts` 在 `wb:rpc` 返回处统一放行 —— `app.info` / `app.bootstrap` 同时 `addRoot(media_root)` 与 `addRoot(cache_root)`；`library.get` 放行 `project.assets[*].path` 与 `project.source_path`；`clip.candidates` / `subtitle.get` 放行 `source_path`；`media.proxy.status` 放行 `proxy_path` 与 `source_path`。只放行绝对路径；任意未授权绝对路径（如 `C:\Windows\System32\drivers\etc\hosts`）继续 `403`。
4. **后端向后兼容字段**：`app.info` 追加 `cache_root`；`subtitle.get` 追加 `source_path` 与 `duration_ms`；`audio.peaks` 的媒体查找顺序扩为 `source（文件存在）→ audio（文件存在）→ proxy（文件存在或 proxy.status 的 proxy_path 文件存在）`，并在时长缺失时从所选资产或 media_info 兜底。RPC 方法名基线维持 **146 不变**，不新增/删除任何方法。
5. **长视频波形优化**：`waveform.py` 保留 `_spawn`、`-threads` 在 `-i` 之前与缓存契约；`bucketize` 改为 C 级 `max`/`min` 峰值运算，`>= 30 min` 长视频使用 `2000 Hz` 自适应采样率（`LONG_DURATION_MS` / `LONG_SAMPLE_RATE`），空采样安全产出全 0。
6. **批次边界**：本批不碰 `bili_scribe/**`、`prompts/**`、`config.py`、`db.py`、`nle.py`、`web/**`、`core/summary/{roles,summarizer}.py`、`notecache.py`；不做批次 4；所有改动留在工作区，待独立审查 `APPROVED` 后交外部主控复检。

## D17.3｜Post-M6 热修：Electron 原生 `fs.pick` 对话框接管、Named Pipe 目录白名单登记与整窗拖拽分发闭环

> 2026-12-07 批次 3 收尾后的热修记录。父决策 D17；本修订只覆盖这三处闭环，不改 D17–D17.2 已冻结的契约面。

1. **`fs.pick` 由 Electron 主进程接管**：`desktop/electron/shell-ipc.ts` 引入 `dialog`，在 `wb:rpc` 里拦下 `fs.pick` 并与 `buildOpenDialogOptions(kind)` 一起交给 `executeFsPick`；**不再把 `fs.pick` 转发给 sidecar**。支持 `dir`（默认）/ `file` / `files` / `audio` / `subtitle` 五种 `kind`：`dir` → `["openDirectory"]`；`files` → `["openFile","multiSelections"]` 且 filters 含常见视频/音频与「全部文件」；`audio` → `["openFile"]` + 常见音频格式；`subtitle` → `["openFile"]` + `srt/ass/ssa/vtt`；`file` → `["openFile"]`。
2. **返回值向后兼容**：契约（`desktop/shared/ipc-contract.ts`）里 `fs.pick` 的 result 由 `{ path: string }` 扩展为 `{ path: string; paths?: string[] }`。多选（`files`）时 `path` 是各绝对路径以 `|` 拼接、`paths` 是同一批路径的数组；单选与选目录时 `paths` 为单元素数组；**取消或无选择时 `{ path: "", paths: [] }`**——旧调用点只读 `path`，行为不变。
3. **`_picked_dirs` 记账改由传输层登记命令完成**：`video_workbench/app/sidecar.py` 的 `_handle_frame` 在 `app.shutdown` 同级新增 `sidecar.register_picked_dir`，校验 `params` 必须是 dict 且 `path` 为非空、绝对、且不以 `\\?\` / `\\.\` 开头的字符串，合法则调 `service._remember_picked_dir(path)` 并回 `{ok: true, result: {ok: true, path}}`，非法回 `VALIDATION / 目录路径不合法`。**该命令不进 `service.py` 的 RPC 路由表**，因此 `tests/wb/rpc_baseline.txt` 与 `test_sidecar_pipe.py` 的 **146 条基线一字不动**。理由：对话框搬到 Electron 后，只有主进程知道"用户真的在系统对话框里点过哪个目录"，而 `service._resolve_manual_out_dir` 只认工作区内或本进程登记过的目录（详见 `service.py` 的 `_remember_picked_dir` / `_resolve_manual_out_dir`）。
4. **渲染进程不许直接调内部方法**：`shell-ipc.ts` 的 `wb:rpc` 在分发前先过 `isInternalSidecarMethod(method)`（`app.shutdown` 或 `sidecar.*` 前缀），命中即 `throw new Error("forbidden internal sidecar method")`。`app.shutdown` 仍然只由主进程在退出编排里直接调 `sidecar.request`；登记命令同理，只有主进程能发。
5. **整窗拖拽分发闭环**：`GlobalDropLayer` 的捕获阶段 `drop` 会 `preventDefault + stopPropagation`，于是页面里 `<DropZone onDrop>` 永远收不到同一次拖放（这曾表现为「拖进新建采集页什么都不发生」）。修法：探测完成后除调用自身 `onFilesRef` 外，再 `window.dispatchEvent(new CustomEvent(WB_GLOBAL_DROP_EVENT = "wb:global-drop", { detail: handled }))`；带 `onFiles` 的 `<DropZone>` 用 `useEffect` 监听该事件，`detail.stage === stage` 时转发给**最新的** `onFiles`（`ref` 保存，避免每次渲染重复解绑/重绑）。语义边界写清：因为 `GlobalDropLayer` 在捕获阶段已 `stopPropagation()`，同一次拖放**不会**再走 `DropZone` 自己的 `onDrop`；而脱离 `GlobalDropLayer` 独立挂载的 `<DropZone>`（如 `LibraryListPanel` / `SubtitleTablePanel`）继续走自有 `onDrop`，完全兼容。
6. **本地导入文案与多选**：`zh-CN.ts` 的 `capture.pick.dir` 由「选择输出目录」改为「选择本地目录」，并补多选提示键；新建采集的「选择本地文件」改为 `fs.pick {kind:"files"}`，一次多选多个视频/音频并按 `paths → path.split("|")` 的优先级去重追加（拆解逻辑抽到 `desktop/src/system/pick-result.ts` 的 `resolvePickedPaths`，三个页面共用）；合并导出 `pickFile()` 同样改 `files`、`pickOutDir()` 保持 `dir`；总结台轻量总结 `pickSubtitle()` 改 `subtitle`。
7. **本批不做的事**：不重打 PyInstaller / `package:dir`（用户可能开着旧绿色版，打包由外部主控复核后统一处理）；不 `git add` / `git commit` / `git push`；不碰 `service.py` 的 RPC 路由表、不改 `check_colors` / CSP / Named Pipe 单连接模型。
8. **验收门禁**：`tests/wb/test_sidecar_pipe.py` + 新增 `tests/wb/test_sidecar_pick_dir.py` + `test_merge_output_dir.py` 全绿且基线仍 146；`ruff check` / `ruff format --check` 现读零新增；`desktop` 的 `typecheck` / `build` / `test:m2` 全 EXIT=0；新增 `desktop/e2e/post-m6-hotfix/unit-checks.mjs` 覆盖 `isInternalSidecarMethod` / `buildOpenDialogOptions` 五种 kind / `executeFsPick` 三条分支 / `wb:global-drop` 分发链 / 三页与文案契约；既有的 `post-m6-b3`、`m4` 单测与 `check_colors.py`、`scan_preburial.py` 保持零命中。

## D17.4｜输入框及选区渲染层右键编辑菜单（方案 B）与 `wb:shell:read-text` 增量（2026-12-08）

> 触发：Electron 主进程未注册 `webContents` `context-menu`，且 `ContextMenu.tsx` 只包裹业务列表，导致所有 `<input>` / `<textarea>` 右键无复制/粘贴菜单。用户拍板采用方案 B（渲染层自绘，视觉与 `.wb-menu__content` 统一）。

1. **Additive IPC 增量（`ShellBridge.readText`）**：在 `desktop/electron/platform/fs-actions.ts` 新增永不抛错的 `readTextFromClipboard()`，经 `wb:shell:read-text` 暴露为 `ShellBridge.readText?: () => Promise<{ ok: boolean; text: string }>`。`sandbox: true` 下渲染层不再触发浏览器剪贴板权限弹窗，旧 preload 缺失时静默降级至 `navigator.clipboard.readText()`。
2. **全局渲染层编辑菜单（`GlobalEditContextMenu`）**：挂载于 `desktop/src/App.tsx` 顶层（覆盖工作台、设置、向导与 Popout 副窗），复用 `.wb-menu__content` / `.wb-menu__item` 样式与 `tokens.css` 语义变量（`z-index` 置于弹窗层之上并阻止冒泡到 Radix `DismissableLayer`）。
   - 对可编辑文本控件（`<input>` 排除非文本类型、`<textarea>`、`[contenteditable]`）：在捕获阶段接管右键，提供 剪切 / 复制 / 粘贴 / 全选（`password` 禁剪切与复制，`readOnly` 禁剪切与粘贴），保持焦点与选区并同步更新 React 受控值与撤销栈。
   - 对非可编辑区已选中文本且未被外层 Radix `ContextMenu` `preventDefault()` 拦截的场景：提供「复制」。

## D17.5｜Windows 快捷方式动态图标与 `SHChangeNotify` 刷新（2026-12-08）

> 触发：从桌面快捷方式 `Desktop\Sublate.lnk` 启动打包版 Sublate 后，切色虽改写了 `.lnk` 磁盘字段，但 `ie4uinit.exe -show` 不向 Explorer 通知具体 `.lnk` 变更，且首次启动或未显示前不触发任务栏重建，导致任务栏图标不同步换色。

1. **Shell 通知补全**：`desktop/electron/platform/window-icon.ts` 新增 `buildShellIconNotifyScript()`，在更新 `.lnk` 后通过隐藏 PowerShell 调用 Win32 `shell32.dll::SHChangeNotify` 依次发送 `SHCNE_UPDATEITEM`（所有更新的 `.lnk` 与新 `.ico`）与 `SHCNE_UPDATEDIR`（对应父目录，采用 `SHCNF_PATHW | SHCNF_FLUSH = 0x1005` 同步冲刷 Explorer 缓存）及 `SHCNE_ASSOCCHANGED`（`SHCNF_FLUSHNOWAIT = 0x2000`），保留 `ie4uinit.exe -show` 作辅助。
2. **启动更新、可见性与连续切色兜底**：`candidateShortcutPaths()` 扩展覆盖 `%PUBLIC%\Desktop\Sublate.lnk` 与 `%ProgramData%\Microsoft\Windows\Start Menu\Programs\Sublate.lnk` 并按规范路径去重；`updateMatchingShortcuts()` 返回实际更新的 `.lnk` 列表，只要列表非空（即使在 `isFirstSync` 首帧）也触发 `bounceTaskbarButton`，并在 `setSkipTaskbar(false)` 还原后再次调用 `win.setIcon(icoPath)`；若窗口尚未 `show()` 则挂一次 `win.once("show")` 延后重建；新增 `commitGeneration` 代际守卫，防止快速「切底色 → 切强调色」时先发 Shell 通知晚归误删最新 `.ico` 或错乱还原任务栏。

---

## D18｜Sublate Parity 批次 1 纯类型 IPC 契约增量（2026-12-09）

> 触发：`desktop/shared/ipc-contract.ts` 要求 additive 增量须先在本文档留痕；上游决策真源见 `docs/decisions-sublate-parity.md`（#2 / #17 / #19）。

1. **只增 TS 类型，不动后端与传输层**：补齐后端已注册的 8 条既有 RPC（`task_mode.list/select/save/delete/pending_merges/confirm_merge/cancel_merge`、`download.retry_failed`），兼容扩展 `job.retry` 的 `pipeline.run` 续跑返回类型；补齐 sidecar/主进程已透传的 4 条 `WbEventMap` 事件类型（`job.finished`、`task_mode.progress`、`task_mode.waiting_merge`、`task_mode.pending_merges`）。
2. **不变量不变**：`tests/wb/rpc_baseline.txt` 零改动；`video_workbench/**` 与 `desktop/electron/**` 本批零改动；CSP `connect-src 'none'`、零 TCP 端口与四窗口安全开关保持原值。

---

## D19｜Sublate Parity 批次 2 纯类型 IPC 契约增量（2026-12-09）

> 触发：`desktop/shared/ipc-contract.ts` 要求 additive 增量须先在本文档留痕；上游决策真源见 `docs/decisions-sublate-parity.md`（#3 / #5 / #6 / #8 / #9，已确认方案 A 零 Python 后端改动）。

1. **只增 TS 类型，不动后端与传输层**：补齐后端已注册的 3 条既有 RPC（`transcribe.languages`、`subtitle.reveal_export`、`style.list`），细化字幕段扩展字段（保留 `words`、`key` 及任意未知字段）、`qc: SubtitleQcIssue[]`、`stats: SubtitleStats`、`pending_optimize` / `pending_split`、`SubtitleExportResult`、`TranscribeModelsResult` / `TranscribeLanguagesResult` 等结构化返回类型（兼容既有 `JsonObject` 消费）。
2. **不变量不变**：`tests/wb/rpc_baseline.txt` 零改动；`video_workbench/**`、`bili_scribe/**` 与 `desktop/electron/**` 本批零改动；既有 `SubtitlePage.tsx` 的 E2E 静态/布局门禁（42/58 双栏、`td:nth-child(4) input`、双 `<DropZone stage="subtitle">` 与 `onSubtitleDrop`）全部保持不破坏。

---

## D20｜Sublate Parity 批次 3 纯类型 IPC 契约增量与缩略图 CSP 放行（A1，2026-12-09）

> 触发：`desktop/shared/ipc-contract.ts` 要求 additive 增量须先留痕；上游决策真源见 `docs/decisions-sublate-parity.md`（#1 / #4 / #7 / #14 / #18，已确认方案 A1：零 Python 后端改动、零修改 `desktop/electron/**`）。

1. **纯类型 RPC 增补（3 条，后端均已注册）**：`merge.reveal_output`（`params: { merge_id?: string }`、`result: { path: string }`）、`fs.media`（`params: undefined`、`result: { path: string; exists?: boolean }`）、`fs.reveal`（`params: { path: string }`、`result: { path: string }`）。
2. **缩略图 CSP 最小放行（方案 A1）**：`desktop/index.html` 的 `Content-Security-Policy` 仅在 `img-src` 补入白名单只读协议 `wb-media:`（`img-src 'self' data: https: wb-media:;`），`connect-src 'none'`、零 TCP 端口与四窗口安全开关保持原值；`LibraryPage` 挂载时调用一次既有 `app.info`，经既有 `shell-ipc.ts:201-210` 自动放行 `media_root` / `cache_root`，零修改 `desktop/electron/**` 且不触碰 `post-m6-b3` 对 `library.list` 白名单空操作的锁。
3. **不变量不变**：`tests/wb/rpc_baseline.txt`、`video_workbench/**`、`bili_scribe/**`、`desktop/electron/**` 本批零改动；移除假控件 `#1`/`#7` 不破坏任何既有 E2E 守卫。

---

## D21｜Sublate Parity 批次 4 纯类型 IPC 契约增量与设置页 9 Tab 方案（1A + 2A，2026-12-09）

> 触发：`desktop/shared/ipc-contract.ts` 要求 additive 增量须先留痕；上游决策真源见 `docs/decisions-sublate-parity.md`（#10 字幕样式 + #11 设置页 6 组全量对齐，已确认方案 1A + 2A：零 Python 后端改动、零修改 `desktop/electron/**`、零修改 `desktop/index.html`）。

1. **纯类型 RPC 增补（23 条既有后端 RPC + 3 条签名对齐）**：
   - 字幕样式（10 新增 + 修正 `style.list` 为列表返回）：`style.get`、`style.save`、`style.delete`、`style.import`、`style.export`、`style.fonts`、`style.render`、`style.effective.get`、`style.effective.put`、`style.effective.reset`。
   - 术语表与缓存（6 条）：`glossary.get`、`glossary.put`、`glossary.import_csv`、`glossary.export_csv`、`subtitle.cache.stats`、`subtitle.cache.clear`。
   - 笔记缓存与提示词（2 条）：`summary.notes.clear`、`summary.prompt.list`。
   - ASR 模型与 CUDA（3 条）：`transcribe.model.download`、`transcribe.model.remove`、`transcribe.cuda.install`。
   - LLM 本机探测与日志（2 条 + 放宽 `llm.models`/`llm.test` 可选对象入参）：`llm.local.probe`、`app.log_tail`。
2. **设置页 7 → 9 Tab 方案（2A）与双入口**：
   - 顶栏严格保持 D17 的 6 阶段不变（绝不新增第 7 个顶栏 Tab）；设置页左侧导航在既有 7 个 `settings-tab-*` 基础上新增 `settings-tab-styles`（「字幕样式」，支持 `#/settings?tab=styles` 直达）与 `settings-tab-subtitle`（「字幕与术语」），并就地补齐 `model`、`download`、`storage`、`about` 四组既有 Tab（低频高级项默认折叠）。
   - 字幕台导出区（`SubtitleExportSection.tsx`）接入同一套字幕样式编辑器的项目级覆写弹窗（`style.effective.get/put/reset` + `style.render({ project_id, time_ms })`）。
3. **关键防线与不变量不变**：
   - `style.render` 生成的 PNG 通过 `wb-media://` 展示，渲染前强制完成 `app.info`（`mediaReady` 门禁）确保 `media_root` 已登记；后端 `service.py:2820` `_style_preview_frame` 按 `kind == "video"` 过滤导致 `real_frame` 回落纯色底图的问题延至批次 6 重打 sidecar 前统一收口（1A），前端照常透传 `project_id/time_ms` 并按 `real_frame` 诚实提示。
   - `scripts/check_colors.py` 零违规：色板预设与预览默认背景只写入 `desktop/src/styles/tokens.css`（`--sub-swatch-*` / `--sub-preview-*`），TS/TSX 严禁任何 `#HEX`/`rgb()`/`rgba()` 字面量。
   - 严格保护 `SettingsPage.tsx` 的既有静态正则守卫（`check-legacy-import-card.mjs`、`s3-youtube-unit-checks.mjs`、全仓零 `--cookies-from-browser`、零裸中文）与全部既有 `settings-*` testid；`tests/wb/rpc_baseline.txt`、`video_workbench/**`、`bili_scribe/**`、`desktop/electron/**`、`desktop/index.html` 本批零改动。

---

## D22｜Sublate Parity 批次 5 纯类型 IPC 契约增量与总结/发布对齐方案（1A + 2A，2026-12-10）

> 触发：`desktop/shared/ipc-contract.ts` 要求 additive 增量须先留痕；上游决策真源见 `docs/decisions-sublate-parity.md`（#12 总结台 + #13 发布台，已确认方案 1A + 2A：零 Python 后端改动、零修改 `desktop/electron/**`、零修改 `desktop/index.html`）。

1. **纯类型 RPC 增补（2 条既有后端 RPC + 1 个可选参数）**：
   - 新增 `publish.withdraw`（`params: { id: string }`，`result: JsonObject`）、`app.open_url`（`params: { url: string }`，`result: { url: string }`），均已在 `video_workbench/app/service.py:1549,1556` 注册。
   - `summary.start` 入参补可选 `extra_prompt?: boolean | null`。
2. **后端 Pydantic 参数缺 `model` 边界（1A）**：
   - `SummaryRefineParams`（`service.py:650-656`）与 `CollectionOverviewParams`（`service.py:766-775`）遗漏声明 `model: str = ""`，导致 `Router.dispatch` 校验时丢弃该字段；与批次 4 登记的 `service.py:2820` 一并延至批次 6 重打 `VideoWorkbenchSidecar.exe` 前统一收口。本批前端完整实现「跟随设置（`""`）+ 模型选择」并按契约透传 `model`（`summary.start` 立即生效）。
3. **发布台状态概览替换假字段（2A）与既有防线**：
   - 移除 `PublishPage.tsx` 顶部读空字段的假 `tags/description/cover/parts` 块，改为展示真实后端状态概览（草稿状态、绑定视频 BV/av、来源总结版本与标题/正文码点字数上限）。
   - 严格守住既有静态与运行期防线：`SummaryPage.tsx` 零 `<textarea`、保留单 `<DropZone stage="summary">` 与 `LightSummary` 拖放辅助函数位置、保留 `CollectionSummary` 的 `String(event.name) !== "job.finished"` 锚点与 `SummaryMarkdown` 的 `data-testid="summary-content"`（零 `dangerouslySetInnerHTML`、零第三方 Markdown 库）、全仓零 `[...A-Za-z...]` 正则、零硬编码色、零原生 `<select>`、全量双语零裸中文。
   - `tests/wb/rpc_baseline.txt`、`video_workbench/**`、`bili_scribe/**`、`desktop/electron/**`、`desktop/index.html`、`desktop/e2e/m6/scan_preburial.py` 本批零改动；`summary.outline` 占位面板按既定蓝图留归批次 6 #20。

---

## D23｜Sublate Parity 批次 6 契约增量、后端 3 处收口与打包验收方案（1A + 2A + 3A，2026-12-13）

> 触发：`desktop/shared/ipc-contract.ts` 要求 additive 增量须先留痕；上游决策真源见 `docs/decisions-sublate-parity.md`（#15 切片台基础补齐 + #16 切片台高级成片四件套 + #20 清零 3 个 `placeholder` 面板 + 3 处挂起后端修复与官方打包验收，已确认方案 `1A + 2A + 3A`）。

1. **纯类型 RPC 增补（9 条既有后端 #16 `clip.*` RPC，零新增后端方法、`rpc_baseline.txt` 保持 150 条）**：
   - 竖屏主体追踪（4 条）：`clip.focus`、`clip.focus.save`、`clip.focus.analyze`、`clip.focus.subject`。
   - 短视频文案（2 条）：`clip.copy`、`clip.copy.save`。
   - 短视频封面（3 条）：`clip.cover`、`clip.cover.frames`、`clip.cover.upload`。
2. **3 处挂起后端修复收口（1A）**：
   - `video_workbench/app/service.py:650-656` `SummaryRefineParams` 补 `model: str = ""`。
   - `video_workbench/app/service.py:766-775` `CollectionOverviewParams` 补 `model: str = ""`。
   - `video_workbench/app/service.py:2820` `_style_preview_frame` 将 `kind == "video"` 修正为 `kind == "source"`（与全库视频源资产口径一致，恢复字幕样式真实视频帧预览）。
3. **NLE 剪映兼容防线（2A）与 #20 占位面板清零**：
   - `NleDeliveryPanel.tsx` 维持 `place_in_app: false`（严守 `s1-nle-unit-checks.mjs:320` 与剪映 v5 兼容防线），补齐 `clip.deliver` 异步作业轮询（`job.get`/`job.finished`）、展示最终落盘 `result.path` / `result.notes` 与「打开目录」`fs.reveal`。
   - `stages.ts` 3 个 `placeholder` 面板（`capture.sources`、`capture.queue`、`summary.outline`）全部接实，且 `WorkspaceDock.tsx` 按 `params.kind` 与 `props.api.id` 双重匹配兼容旧持久化布局；`STAGES` 严格保留 6 阶段与既有声明格式。
4. **守卫红线与本地打包验收（3A）**：
   - `desktop/electron/**`、`desktop/index.html`、`bili_scribe/**`、`tests/wb/rpc_baseline.txt`、`desktop/e2e/m6/scan_preburial.py` 零改动；严格保活 `s1-nle-unit-checks.mjs`、`post-m6-hotfix/unit-checks.mjs`、`post-m6-b3/unit-checks.mjs`、`check_css_classes.mjs`、`check_colors.py`、`scan_preburial.py`。
   - 使用官方环境 `scripts/build_desktop_release.py`（重编 `desktop/sidecar/VideoWorkbenchSidecar.exe` + 同步 LGPL FFmpeg + 生成安装包）与 `scripts/accept_desktop_package.py --no-build` 跑通本地全量打包验收，仅本地存档，不 push、不建 tag/Release。
