# M0-QA 验收报告（t4）

- 任务：M0-QA 真窗 smoke、206、零端口、防孤儿、截图、配置 sha256
- 执行人：qa-e2e-parity-implementer（本卡唯一写者）
- 仓库：`C:\Users\b1596\Desktop\videoworkbench（dsh）\repo`
- 执行时间：2026-12-01 00:21–00:41（本地）；smoke startedAt = 2026-11-30T16:23:34.771Z
- 结论：**PASS**。全部验收项通过；未修改产品源码；未执行 git 写命令。
- 环境：Windows-11-10.0.26200-SP0；Electron 45.5.0；Chrome 156.0.8078.109；Node 24.22.3；Python 3.14.0（`C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe`）。

## 1. 构建与 smoke

### 1.1 npm run build

命令原文（工作目录 `repo\desktop`）：

```powershell
npm run build
```

读数：`BUILD_EXIT=0`。tsc 无报错；vite 16 modules transformed，产出：

| 产物 | 大小 |
|---|---|
| dist/index.html | 0.65 kB（gzip 0.38 kB） |
| dist/assets/index-Tsei7EwB.css | 1.59 kB（gzip 0.69 kB） |
| dist/assets/index-CBj5VvNd.js | 221.12 kB（gzip 69.44 kB） |

（vite 输出一条 ESM-in-CommonJS 配置加载的 future warning，不影响构建，exit 0。）

### 1.2 npm run typecheck

命令原文（`repo\desktop`）：

```powershell
npm run typecheck
```

读数：`TYPECHECK_EXIT=0`（tsc -p tsconfig.json --noEmit，无输出）。

### 1.3 npm run smoke

命令原文（`repo\desktop`）：

```powershell
npm run smoke
```

读数：`SMOKE_EXIT=0`；smoke.json = `desktop/.smoke/smoke.json`；durationMs=2770。

smoke.json 的 9 项 checks 全部为 true：

| check | 值 |
|---|---|
| appInfoOk | true |
| firstRangeStatus206 | true |
| rangeProbe206 | true |
| rangeHeadersOk | true |
| readyStateAtLeast2 | true |
| seekedToHalf | true |
| unauthorized403 | true |
| appShellRendered | true |
| noTcpListeners | true |

`errors=[]`（0 条）。

任务卡六项断言：

| 断言 | 实测 | 结果 |
|---|---|---|
| app.name = VideoWorkbench | VideoWorkbench | PASS |
| version 非空 | 0.5.0 | PASS |
| media.firstRangeStatus = 206 | 206 | PASS |
| media.readyState >= 2 | 4 | PASS |
| media.unauthorizedStatus = 403 | 403 | PASS |
| media.seekRatio ∈ [0.45, 0.55] | 0.5 | PASS |

其他读数：pipeName=`wb-rpc-47048-3c10ce01`，sidecarMode=python，jobObject.ready=true；rangeRequestCount=2；rangeHeaders：`accept-ranges: bytes`、`content-range: bytes 0-1023/411951`、`content-length: 1024`、`content-type: video/mp4`；tcpListeners=[]。

## 2. 零端口

命令/范围：

```powershell
# 基线（smoke 前）
Get-NetTCPConnection -State Listen | ForEach-Object { "$($_.LocalAddress):$($_.LocalPort)|$($_.OwningProcess)" } | Sort-Object -Unique
netstat -ano
# smoke:hold 存活期间，对 electron/sidecar/helper/深层 python 逐 PID 查询
Get-NetTCPConnection -State Listen -OwningProcess <PID>
netstat -ano | Select-String 'LISTENING'  # 再按 PID 过滤
```

读数：

| 项 | 结果 |
|---|---|
| 基线 LISTENING 端点数（去重） | 74 |
| smoke 后 LISTENING 端点数（去重） | 74 |
| 新增端点（after − before） | 0 |
| smoke electronPid / sidecarPid / helperPid | 47048 / 29948 / 47928 |
| smoke 后上述 PID 的 LISTENING 条目 | 0（进程已退出） |
| hold 存活期 electron=29384、sidecar=10624、helper=47980、深层 python=6728 的 LISTENING | 逐 PID 均为 0 |
| netstat LISTENING 中匹配上述 PID 的行数 | 0 |
| smoke.json checks.noTcpListeners / tcpListeners | true / [] |

快照文件：`listening-before.txt`、`listening-after-smoke.txt`、`netstat-before.txt`、`netstat-after.txt`、`zero-port-check.txt`（同目录）。

## 3. 防孤儿（smoke:hold + 强杀 Electron）

命令原文（`repo\desktop`）：

```powershell
npm run smoke:hold
# 读 desktop/.smoke/hold.json 后：
taskkill /F /PID <electronPid>
Start-Sleep -Seconds 5
Get-Process -Id <sidecarPid>,<helperPid>,<deepPythonPid>
tasklist /FI "PID eq <PID>"
```

实测读数：

| 项 | PID | 结果 |
|---|---|---|
| hold.json electronPid | 29384 | taskkill：SUCCESS: The process with PID 29384 has been terminated. |
| hold.json sidecarPid（launcher） | 10624 | 5 秒后不存在 |
| hold.json jobObjectHelperPid | 47980 | 5 秒后不存在 |
| sidecar 深层 python 子进程 | 6728 | 5 秒后不存在 |

轮询 10 次（每次 500ms）：`POLL_0 aliveCount=0`，即 5 秒等待结束时已全部清理，`ALL_TARGET_PIDS_GONE=True`。tasklist 三次均返回 `INFO: No tasks are running which match the specified criteria.`；残留 electron.exe / `python.exe --sidecar-pipe` 进程为空。hold 后台任务最终 `completed`（exit code 0）。

证据：`orphan-check.txt`。

## 4. 截图

| 文件 | 尺寸 | SHA256 | 字节 |
|---|---|---|---|
| desktop/tests/evidence/M0/smoke.png | 984x575 | 4e8d3af9e48f6d05ba16a10f84080c040bb0d9d22f7fa57f595551cd43921993 | 63614 |
| desktop/tests/evidence/M0/app-shell.png | 1264x735 | caa756d5fb78b1c47417e3f5bc6ad0bc77b49521b7206dd5edabb4d774104b12 | 25963 |
| docs/screenshots/desktop-pro-m0/m0-shell.png | 984x575 | 4e8d3af9e48f6d05ba16a10f84080c040bb0d9d22f7fa57f595551cd43921993 | 63614 |
| desktop/tests/evidence/M0/smoke.json | - | b5ae4d611fc76b3a5d526bf1be0c4d7ba31a483148e4424810d6877e879d6bb7 | 6600 |
| docs/screenshots/desktop-pro-m0/smoke.json | - | b5ae4d611fc76b3a5d526bf1be0c4d7ba31a483148e4424810d6877e879d6bb7 | 6600 |

复制后哈希与源文件逐一比对：`MATCH=True`（保留原像素，无重编码）。smoke.png 为隐藏真窗的 <video> 测试画面 + app.info JSON；app-shell.png 为正式 App 点「读取后端信息」后的 React 外壳。

## 5. 配置 sha256（before / after）

命令原文：

```powershell
Get-FileHash -LiteralPath <file> -Algorithm SHA256
(Get-Item -LiteralPath <file>).Length
```

| 配置文件 | before SHA256 | before 字节 | after SHA256 | after 字节 | 一致 |
|---|---|---|---|---|---|
| C:\Users\b1596\.video-workbench\config.yaml | 83a76d0fa01804d991caae157b0a50091aa7ed7659cb113905d14d2161bb8b0e | 4802 | 83a76d0fa01804d991caae157b0a50091aa7ed7659cb113905d14d2161bb8b0e | 4802 | true |
| C:\Users\b1596\.bili-scribe\config.yaml | 619e28cfef528d0091cf1042932bcf201e30e08162cd35de46a22a76b37bc441 | 4372 | 619e28cfef528d0091cf1042932bcf201e30e08162cd35de46a22a76b37bc441 | 4372 | true |
| C:\Users\b1596\.bili-scribe\workbench.json | 0afac4091c905abccbb7b21a161a6d985f2dcc21e176cb8bdebeb8af6428fcb8 | 4298 | 0afac4091c905abccbb7b21a161a6d985f2dcc21e176cb8bdebeb8af6428fcb8 | 4298 | true |

三份均与 lead 提供的开工前现值逐字一致；无 ABSENT。证据：`config-sha256.txt`。

## 6. 机械门禁

命令原文（工作目录 `repo`）：

```powershell
& "C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe" scripts/check_colors.py --root desktop/src
& "C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe" scripts/check_colors.py --root desktop/electron
& "C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\ruff.exe" check video_workbench/app/sidecar.py video_workbench/desktop.py tests/wb/test_sidecar_pipe.py
& "C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\ruff.exe" format --check --diff video_workbench/app/sidecar.py video_workbench/desktop.py tests/wb/test_sidecar_pipe.py
```

读数：

| 命令 | 结果 |
|---|---|
| check_colors.py --root desktop/src | `CHECK_COLORS_SRC_EXIT=0`（无硬编码颜色，tokens.css 除外） |
| check_colors.py --root desktop/electron | `CHECK_COLORS_ELECTRON_EXIT=0` |
| ruff check（范围：video_workbench/app/sidecar.py、video_workbench/desktop.py、tests/wb/test_sidecar_pipe.py 共 3 文件） | `All checks passed!`（剩余 0 条），exit 0 |
| ruff format --check --diff（同 3 文件） | `3 files already formatted`（0 files would be reformatted），exit 0 |
| desktop/dist/index.html CSP | 含 `connect-src 'none'`：true |

## 7. Python 全量回归

命令原文（工作目录 `repo`）：

```powershell
& "C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe" -m pytest tests/wb -q
```

读数（最后一行）：

```
2439 passed, 1 skipped in 893.41s (0:14:53)
```

`pytest exit code = 0`；skip 为既有跳过项（1 条）。日志：`pytest-tests-wb.log`。

## 8. 证据文件清单（desktop/tests/evidence/M0/）

| 文件 | 用途 |
|---|---|
| smoke.json | 本次 smoke 原始结果（9 checks） |
| smoke.png | video 元素 + app.info JSON 截图 |
| app-shell.png | 正式 App shell 截图 |
| report.md | 本报告 |
| config-sha256.txt | 三份配置 before/after sha256 |
| listening-before.txt / listening-after-smoke.txt | LISTENING 端点快照 |
| netstat-before.txt / netstat-after.txt | 原始 netstat 输出 |
| zero-port-check.txt | 零端口核对汇总 |
| orphan-check.txt | 防孤儿核对汇总 |
| npm-smoke.stdout.log / npm-smoke.stderr.log | smoke 标准输出/错误捕获（本次 0 字节） |
| pytest-tests-wb.log | pytest 全量结果 |

## 9. 未验证项

- `scripts/accept_desktop_package.py` 打包验收按 M0 任务卡允许后置，本卡未创建/未执行；安装包与代码签名行为未验证。
- smoke 仅执行 1 次；未做长时间浸泡、重复压力与多 GPU/多分辨率兼容矩阵。
- pytest 覆盖 `tests/wb` Python 回归；desktop TypeScript 侧无独立单元测试套件，其端到端证据为本卡 smoke/截图。
- 零端口为快照口径（netstat/Get-NetTCPConnection 采样）；实测 PID 级监听为 0、9 项 checks 的 noTcpListeners=true，但未做内核级持续抓包。
- 截图覆盖 M0 的最小外壳与 video 播放链路，不覆盖 M1+ Dockview 布局。
