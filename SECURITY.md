# 安全策略（Security Policy）

Sublate（原 VideoWorkbench）是一个**本地优先**的桌面视频工作台。所有素材、字幕、总结与配置都留在你自己的机器上。本文件说明：怎么报告安全问题、这个软件在网络上到底做了什么、以及怎么核对下载到的安装包没有被篡改。

---

## 1. 报告安全问题

如果你发现了安全缺陷，请**不要**先开公开 issue，直接私下告诉我们，给修复留出时间。

- **首选渠道**：在仓库的 **Security → Report a vulnerability** 页面提交私密安全通告（GitHub Private Vulnerability Reporting）。
- **备选渠道**：给仓库维护者发 GitHub 私信，或开一个只写「我需要一个私密联系方式，涉及安全问题」的 issue（不写任何细节），维护者会把你转到私密通道。
- **请一并提供**：受影响的版本（见「设置 → 关于」里的版本号）、Windows 版本、复现步骤、能证明问题存在的最小样例（日志片段、截图、命令输出）。有 PoC 更好。
- **请不要**在报告里附带真实账号密码、B 站 Cookie（`key.bin`）、大模型 API Key。需要复现鉴权相关问题时，用你自己临时生成的无效凭据。

### 响应预期

| 阶段 | 预期 |
|---|---|
| 确认收到 | 7 天内 |
| 初步判定（是否成立、影响面） | 14 天内 |
| 修复或缓解方案 | 视严重程度，通常 30 天内；复杂问题会同步进度 |
| 公开披露 | 修复版本发布后，与报告者协商时间；默认在 Release Notes 里致谢（可要求匿名） |

这是单人维护的开源项目，以上是**尽力而为**的承诺，不是商业 SLA。我们不会因为你的报告而采取任何法律行动。

### 范围

**在范围内**：桌面应用本体（Electron 主进程与渲染进程）、Python Sidecar、内置 FFmpeg 的调用方式、`wb-media://` 协议、安装器与卸载器、构建产物与 GitHub Actions 工作流。

**通常不在范围内**：上游第三方组件自身的漏洞（FFmpeg、Electron、faster-whisper、yt-dlp 等 —— 请报给上游，我们会跟进升级）、需要攻击者已经拿到本机管理员权限或物理接触设备才能利用的问题、你自己机器上被改过的构建产物。

---

## 2. 本地优先与零遥测

### 没有遥测，没有后台上报

- 本软件**不含任何统计、埋点、崩溃上报或使用行为上报**。没有 Google Analytics、没有 Sentry、没有任何自建上报端点。
- 你生成的转录、字幕、总结、切片、封面、导出文件，全部只写在你本机的目录里（`~/.video-workbench/` 与你自己选的项目目录）。本软件**绝不创建、绝不写入** `~/.bili-scribe/` —— 那是上游 bili-scribe 自己的家。
- 向外请求包括你主动触发的动作（下载视频、拉取语音模型、调用你自己配置的大模型 API），以及**默认开启的自动检查更新**：桌面版默认每 24 小时最多一次向 GitHub Releases（`api.github.com/repos/cunnak/sublate/releases/latest`，限流时回退 `github.com` 官方发布页）发起只读 HTTPS 查询。自动检查**只读取版本元数据**，不携带素材、Cookie 或大模型 Key，也不会自动下载或安装更新。你可以在 **设置 → 更新** 关闭「启动时自动检查更新」（`desktop.auto_check_updates=false`）彻底停止这项后台请求。所有请求都不经过我们的自建服务器 —— 我们没有服务器。

### 零 TCP 监听端口

- 桌面壳**不监听任何 TCP / HTTP / WebSocket 端口**。不提供本地 HTTP 服务，也没有「localhost:xxxx 的调试接口」。
- 前端与后端的唯一通道是 **Windows 命名管道（Named Pipe）**；渲染进程读媒体文件走白名单只读协议 `wb-media://`。
- 你可以在 PowerShell 里自己验证：应用运行期间执行 `Get-NetTCPConnection -State Listen | Where-Object OwningProcess -in (Get-Process Sublate,VideoWorkbenchSidecar).Id`，结果应为空。

### 严格 CSP

- 渲染进程的 Content-Security-Policy 是 `connect-src 'none'`：页面本身**不允许发起任何 fetch / XHR / WebSocket**。渲染器自身的网络动作被 CSP 禁掉；主进程更新器在默认设置下每 24 小时最多一次检查 GitHub Releases（可在设置中关闭），其余业务网络请求只在你主动操作时发生。
- `nodeIntegration` 关闭、`contextIsolation` 开启，渲染进程只能通过 preload 暴露的白名单 IPC 接口访问主进程能力。

### 数据落点

| 内容 | 位置 |
|---|---|
| 工作台配置 | `~/.video-workbench/workbench.json`（**单文件，唯一真源**，顶层带 `schema_version`） |
| 数据库 | `~/.video-workbench/wb.db` |
| B 站登录凭据 | `~/.video-workbench/key.bin` |
| 语音模型缓存 | 由你的配置决定，默认在 HuggingFace 缓存目录 |
| 卸载 | 默认**保留**用户数据（`deleteAppDataOnUninstall: false`），要彻底清除请手动删除上述目录 |

---

## 3. 校验下载的安装包（SHA256SUMS）

每个 Release 都附带一个 `SHA256SUMS.txt`，覆盖同一版本的所有发行文件：

```text
<sha256>  Sublate-Setup-<version>-win-x64.exe
<sha256>  Sublate-<version>-win-x64-portable.zip
```

### Windows PowerShell 校验

```powershell
# 1) 进到下载目录
cd $env:USERPROFILE\Downloads

# 2) 逐文件算哈希，和 SHA256SUMS.txt 里那一行比对
Get-FileHash .\Sublate-Setup-<version>-win-x64.exe -Algorithm SHA256 | Format-List
Get-FileHash .\Sublate-<version>-win-x64-portable.zip -Algorithm SHA256 | Format-List
```

更省事的写法（自动比对整份清单，全部匹配才打印 OK）：

```powershell
cd $env:USERPROFILE\Downloads
$sums = Get-Content .\SHA256SUMS.txt
$bad = @()
foreach ($line in $sums) {
  if (-not $line.Trim()) { continue }
  $parts = $line -split '\s+', 2
  $want  = $parts[0].ToLower()
  $file  = $parts[1].Trim()
  $got   = (Get-FileHash ".\$file" -Algorithm SHA256).Hash.ToLower()
  if ($got -ne $want) { $bad += "$file  期望 $want  实际 $got" }
}
if ($bad.Count -eq 0) { Write-Output "OK: 所有文件哈希与 SHA256SUMS.txt 一致" } else { $bad }
```

### 便携 ZIP 的额外校验

便携包是绿色版，解压即用。校验完 ZIP 的哈希之后，解压到**一个独立目录**再运行 `Sublate.exe --package-probe`，正常应打印一份含 `"ok": true` 的 JSON —— 这能同时证明包是完整的、内置组件（Sidecar、LGPL FFmpeg）没缺。

---

## 4. 关于 Windows SmartScreen 的提示

第一次运行安装包或 `Sublate.exe` 时，Windows 可能弹出蓝色窗口：

> **Windows 已保护你的电脑** —— 应用不是常见的下载，可能不安全。

这是 SmartScreen 的**信誉判定**，不是杀毒引擎报毒。原因很具体：

- 本项目是**个人维护的开源项目**，**没有购买商业代码签名证书**（OV 证书每年数百美元，EV 证书更贵，且需要企业主体资质）。没有签名 → 没有累积的下载信誉 → SmartScreen 对陌生发行方默认拦一下。
- 这个提示只代表「Windows 不认识这个发行方」，不代表「检测到恶意代码」。带签名的软件一样可能有问题，没签名的软件一样可能是干净的 —— 签名证明的是「谁做的」，不是「做了什么」。

### 你可以这样降低风险

1. **只用官方 Release**：从本仓库的 GitHub Releases 页面下载，不要用第三方网盘转存或「绿色破解版」。
2. **校验哈希**：按上一节的 `SHA256SUMS.txt` 流程核对，哈希一致说明文件在传输过程中没有被替换。
3. **看构建可追溯性**：Windows 发行包由仓库内的 GitHub Actions 工作流（`.github/workflows/build-windows.yml`）在 GitHub 托管的 `windows-latest` runner 上构建，构建脚本、依赖版本与 FFmpeg 的 SHA256 全部写在仓库里。你可以在 Actions 页面看到每次构建的完整日志，也可以 fork 后自己跑一遍比对产物。
4. **想继续运行**：点「更多信息」→「仍要运行」。
5. **不放心就自己构建**：仓库里有完整的一键发行脚本 `scripts/build_desktop_release.py`，本机构建出的包和 Release 包走的是同一套流程。

### 内置 FFmpeg 的许可状态

发行包内置的是 **LGPL 构建的 FFmpeg**（`BtbN/FFmpeg-Builds` 的 `win64-lgpl` 变体），**不包含** `libx264` / `libx265` 等 GPL 组件。版本号、下载来源与逐文件 SHA256 记录在 `THIRD_PARTY_NOTICES.md`，安装后的 `resources/THIRD_PARTY_NOTICES.md` 也有一份。想换成自己的 FFmpeg：设置页可以指向本机 `ffmpeg.exe` 路径覆盖内置版本。

---

## 5. 支持的版本

只有**最新 Release** 会收到安全修复。旧版本请升级后再报告问题；如果问题在最新版已修复，我们会告知你从哪个版本开始修好。

---

最后更新：随每次发行同步。若你发现本文件与实际行为不符，**那本身就是一个问题**，请按第 1 节报告。
