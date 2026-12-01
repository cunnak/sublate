# M2 验收证据包（Desktop Pro Redesign）

- 生成者：lead（M2 收口修复后复跑；原 QA 证据基线保留）
- 生成时间：2026-12-01T10:57Z（本机，收口修复后复跑）
- 仓库：C:/Users/b1596/Desktop/videoworkbench（dsh）/repo
- 本轮写范围：desktop/electron/{main,shell-ipc,titlebar-theme,smoke-runner}.ts、desktop/electron/m2-selftest.cjs、desktop/src/theme/titlebar-theme.ts、desktop/src/system/sound.ts、desktop/e2e/m2/**、desktop/tests/evidence/M2/**、docs/screenshots/desktop-pro-m2/**
- Git：未执行任何 Git 写操作；本轮源码改动见 §0。
- 结论：机械门禁全绿；E2E 62/62 PASS，failed=0，consoleErrors=0，exit 0。人工/系统级未验证项单列在 §10。

## 0. M2 收口修复（本轮）

- `app` 模式启动竞态：`main.ts` 在调用 `startSidecar(false)` 之前注册 `sidecar.on("connected")`；连接后重新 `jobKeeper.assignTree(child.pid)`，再执行 `refreshDesktopPrefs()` 与 `hydrateJobs()`。E2E 新检查 `app boot hydrates non-default sound_mode=muted from workbench prefs` 读数为 `{"soundMode":"muted","waitError":null}`，日志含 `job hydration complete: 0 job(s)`。
- 标题栏 Mica：去掉探测窗 `transparent: true` 与主进程颜色字面量；透明窗口背景改由渲染端 `--window-bg-mica` 计算值传入（E2E `m2-b01` 读数 `windowBgMica:"#0000"`）；`setTitleBarOverlay` 先于 `setBackgroundMaterial`；`nativeTheme.themeSource` 按皮肤同步明暗（studio/ark=dark、exhibition=light、system=system）。真实系统窗口截图见 `m2-mica-real-window-on.png` / `m2-mica-real-window-off.png`：studio Mica on 的标题栏拖拽区（400,10）为 `#202020`、右侧原生按钮区（1260,10）为 `#1F1F1F`；Mica off 同两点均为 `#161617`。Mica on 与 off 的拖拽区差 `#202020` vs `#161617`，证明 DWM Mica 真实显示；on 的拖拽区与原生按钮区仅差 1 个灰度级（`#202020` vs `#1F1F1F`），无旧版 `#9A9A9A` 对 `#494949` 的明暗缝。像素证据：`desktop/tests/evidence/M2/mica-real-window-pixels.json`。
- 提示音：`sound.ts` 只监听 `app.sound`，不再把通用 `app.toast` 当提示音；主进程拆分出 `desktop/electron/shell-ipc.ts`，`main.ts` 收敛到 445 行、`shell-ipc.ts` 566 行；app 模式日志落 `app.getPath("logs")/main.log`，smoke/hold 仍落 `smokeDir/main.log`。
- 验证命令与读数见 §1；三份真实配置 sha256 见 §9。

## 1. 机械验收门禁

### 1.1 M2 E2E 主门禁

- 命令原文：node desktop/e2e/m2/run.mjs
- 工作目录：repo
- 范围：M2 E2E harness（主窗三皮肤、标题栏/Mica、单实例、任务栏、Toast/提示音、CleanFeed、100%/150% DPI、app 模式启动预取）
- 读数：[m2-e2e] VERDICT PASS checks=62 failed=0 consoleErrors=0；进程 exit 0；desktop/tests/evidence/M2/e2e-metrics.json 中 checks.length=62、checks.filter(!pass).length=0
- 关键复核：B-01 三皮肤×两视口 6/6 PASS；titlebar height=38px、reserve=144px；Mica backgroundMaterial="mica"、backgroundColor="#000000"、overlay.color="#ffffff85"；sound_mode=all 只派发 ["app.sound"]；app boot 预取 soundMode="muted" 且日志含 job hydration complete；consoleErrors=0
- 日志：desktop/tests/evidence/M2/gates/e2e-final.log（desktop/tests/evidence/M2/e2e-run.log 为同一份最终日志）
- 截图：见 §2–§7；PNG 只保存在 docs/screenshots/desktop-pro-m2/
- 未验证项：见 §10

### 1.2 TypeScript / 构建

| 项 | 命令原文 | 工作目录 | 读数 | 日志 |
|---|---|---|---|---|
| renderer typecheck | npm run typecheck | repo/desktop | exit 0；tsc -p tsconfig.json --noEmit | gates/typecheck.log |
| electron typecheck | npx tsc -p tsconfig.electron.json --noEmit | repo/desktop | exit 0 | gates/tsc-electron.log |
| production build | npm run build | repo/desktop | exit 0；vite v8.4.0，2277 modules transformed，built in 388ms | gates/build.log |
| smoke | npm run smoke | repo/desktop | exit 0；smoke.json.ok=true；checks.noTcpListeners=true；checks.netstatOk=true；tcpListeners=[]；checks.m2ShellBridge=true；m2Shell.overlayHeight=38、m2Shell.overlayColor="#161617"、m2Shell.backgroundColor="#161617"、m2Shell.nativeControlsWidth=144、m2Shell.micaBackgroundMaterial="mica"、m2Shell.micaBackgroundColor="#000000"、m2Shell.micaThemeOk=true；errors=[] | gates/smoke.log；desktop/.smoke/smoke.json |

### 1.3 单元/纯逻辑测试

- 命令原文：npm run test:m2
- 工作目录：repo/desktop
- 范围：desktop/electron/m2-selftest.cjs（不启动 Electron 窗口；纯逻辑）
- 读数：exit 0；{"ok":true,"aggregate":{"empty":"none","single":"normal","multi":"normal","failed":"error","paused":"paused"},"heavy":{"pipelineRun":true,"subtitleTranslate":true,"pausedHeavy":false,"runningHeavy":true},"powerSave":{"starts":2,"stops":2,"active":false},"sound":{"canceled":false,"succeeded":true},"pipeline":{"title":"项目 A","type":"pipeline.run","projectId":"project-1"},"titleBar":{"height":64,"systemDark":"studio","systemLight":"exhibition","themeSource":{"studio":"dark","ark":"dark","exhibition":"light","system":"system"},"transparentWindow":"#0000"},"cleanFeed":{"moved":true,"kept":false}}
- 新增回归：取消任务不响铃（sound.canceled=false）；pipeline 终态缺少 job 行时从已有快照保留 title/type/projectId（pipeline.title="项目 A"、type="pipeline.run"、projectId="project-1"）
- 日志：gates/test-m2.log
- 补充 4 皮肤 × 系统深浅 + 终态 powerSave：node desktop/e2e/m2/unit-checks.mjs → exit 0，{"ok":true,"skinCases":8,"cases":[{"skin":"studio","dark":true,"expected":"studio"},{"skin":"studio","dark":false,"expected":"studio"},{"skin":"ark","dark":true,"expected":"ark"},{"skin":"ark","dark":false,"expected":"ark"},{"skin":"exhibition","dark":true,"expected":"exhibition"},{"skin":"exhibition","dark":false,"expected":"exhibition"},{"skin":"system","dark":true,"expected":"studio"},{"skin":"system","dark":false,"expected":"exhibition"}],"power":{"starts":2,"stops":2,"activeAfterDispose":false,"states":[{"active":true,"id":1,"reason":"heavy-start"},{"active":false,"id":null,"reason":"idle"},{"active":true,"id":2,"reason":"retry-start"},{"active":false,"id":null,"reason":"idle"},{"active":false,"id":null,"reason":"idle"}]}}（studio/ark/exhibition 各 dark/light，system dark→studio、system light→exhibition；失败/取消终态均 stop）
- 覆盖：任务聚合 0/1/多任务、失败优先、暂停、清除路径；flash/Toast/sound 门控；powerSave start/stop、失败/取消终态 stop、dispose 不泄漏；标题栏高度/颜色校验；CleanFeed 坐标回笼；系统深浅映射。

### 1.4 颜色与依赖许可

| 项 | 命令原文 | 范围 | 读数 | 日志 |
|---|---|---|---|---|
| 颜色 token（渲染层） | C:/Users/b1596/Desktop/视频内容总结/.venv/Scripts/python.exe scripts/check_colors.py --root desktop/src | desktop/src | exit 0；[check_colors] OK：...desktop\src 没有硬编码颜色（tokens.css 除外） | gates/check-colors-src.log |
| 颜色 token（主进程） | C:/Users/b1596/Desktop/视频内容总结/.venv/Scripts/python.exe scripts/check_colors.py --root desktop/electron | desktop/electron | exit 0；[check_colors] OK：...desktop\electron 没有硬编码颜色（tokens.css 除外） | gates/check-colors-electron.log |
| 依赖许可 | node desktop/e2e/m2/license-scan.mjs | desktop/package-lock.json、desktop/e2e/package-lock.json | exit 0；denied=[]、missingLicense=[]、verdict="pass" | gates/license-scan.log |

### 1.5 真实 powerSaveBlocker probe

- 命令原文：Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue; Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue; & .\desktop\node_modules\electron\dist\electron.exe .\desktop\e2e\m2\power-save-probe.cjs
- 工作目录：repo
- 范围：真实 Electron 运行时 + 真实 powerSaveBlocker（非 mock）
- 读数：M2_POWER_SAVE_PROBE={"idle":{"active":false,"id":null,"reason":"idle"},"started":{"active":true,"id":0,"reason":"probe-heavy"},"startedAgain":{"active":true,"id":0,"reason":"probe-heavy"},"stopped":{"active":false,"id":null,"reason":"idle"},"nativeIsStartedAfterStart":true,"nativeIsStartedAfterStop":false,"nativeIsStartedAfterDispose":false}
- 日志：gates/power-save-probe.log
- 说明：重复 refresh 不重复 start（id 仍为 0）；停止后 native 状态为 false；dispose 后也为 false。

### 1.6 工作区状态

- 命令原文：git status --porcelain
- 范围：仓库根
- 读数：M2 源码（desktop/electron/**、desktop/src/**、desktop/shared/ipc-contract.ts 等）、M2 证据（desktop/e2e/m2/、desktop/tests/evidence/M2/、docs/screenshots/desktop-pro-m2/）；另有 M3 预埋/路线文档（docs/decisions-oss-roadmap-phase0.md、docs/handoff-gemini-m3-m6-preburial.md、docs/research/、docs/roadmap/），不属于 M2 提交、按 pathspec 排除。无 desktop/e2e/node_modules/、desktop/dist/、desktop/dist-electron/、desktop/.smoke/。
- 日志：gates/git-status.log

## 2. M2-1｜38px 融合标题栏与动态主题

- 命令原文：§1.1 的 node desktop/e2e/m2/run.mjs
- 范围：studio / ark / exhibition 三皮肤；1280×800 与 1100×720；exhibition + Mica
- 读数：
  - 顶栏像素：studio #161617、ark #090A0B、exhibition #F7F7F5；三皮肤在 1280×800 与 1100×720 均命中（6/6 PASS）。
  - 标题栏实测：getBoundingClientRect()={x:0,y:0,width:1280,height:38,right:1280,left:0}；右侧原生控制区预留 width:144px；主题菜单 overlapsReserve:false。
  - Mica：{"style":"hidden","overlay":{"height":38,"color":"#ffffff85","symbolColor":"#141716"},"backgroundMaterial":"mica","backgroundColor":"#000000","nativeControlsWidth":144,"skin":"exhibition"}
  - Mica 窗口底色 token：E2E B01 计算样式 `windowBgMica="#0000"`（token `--window-bg-mica`），与 selftest 输入一致。
  - 真实系统窗口（wincu 截图，hwnd=14225638）：studio Mica on 拖拽区 `#202020`、原生按钮区 `#1F1F1F`；Mica off 同两点 `#161617`。像素读数：`desktop/tests/evidence/M2/mica-real-window-pixels.json`。
- 截图：
  - [m2-b01-studio-1280x800.png](docs/screenshots/desktop-pro-m2/m2-b01-studio-1280x800.png)、[m2-b01-studio-1100x720.png](docs/screenshots/desktop-pro-m2/m2-b01-studio-1100x720.png)
  - [m2-b01-ark-1280x800.png](docs/screenshots/desktop-pro-m2/m2-b01-ark-1280x800.png)、[m2-b01-ark-1100x720.png](docs/screenshots/desktop-pro-m2/m2-b01-ark-1100x720.png)
  - [m2-b01-exhibition-1280x800.png](docs/screenshots/desktop-pro-m2/m2-b01-exhibition-1280x800.png)、[m2-b01-exhibition-1100x720.png](docs/screenshots/desktop-pro-m2/m2-b01-exhibition-1100x720.png)
  - [m2-b01-exhibition-mica-on-1280x800.png](docs/screenshots/desktop-pro-m2/m2-b01-exhibition-mica-on-1280x800.png)
  - [m2-mica-real-window-on.png](docs/screenshots/desktop-pro-m2/m2-mica-real-window-on.png)（studio，Mica on，真实窗口）
  - [m2-mica-real-window-off.png](docs/screenshots/desktop-pro-m2/m2-mica-real-window-off.png)（studio，Mica off，真实窗口）
- 未验证：Snap Layouts、原生窗口按钮/拖拽缩放/贴靠，见 §10。

## 3. M2-2｜单实例锁

- 命令原文：§1.1 的 node desktop/e2e/m2/run.mjs
- 范围：正常 app 模式启动第二个 Electron 实例
- 读数：
  - 第二实例 {"code":0,"ms":418}；主进程 singleInstanceLock:true、secondInstanceCount:1
  - 第二实例前后 BrowserWindow 页面数 {"before":1,"after":1}
  - 第二实例前后子进程计数 {"before":6,"after":6}（sidecar/渲染子进程未新增）
- 截图：无（该测试为进程级读数）
- 未验证：第二实例命令行参数写入日志的文本内容未单独读取（只验证了锁与计数）。

## 4. M2-3｜powerSaveBlocker 防睡眠

- 命令原文：§1.5 的 Electron probe；§1.3 的 npm run test:m2
- 范围：重任务 active → start；重复刷新不重复 start；清空/终态 → stop；dispose 不泄漏 id
- 读数：
  - 真实 probe：started.active=true,id=0；startedAgain.id=0（未重复 start）；stopped.active=false,id=null；nativeIsStartedAfterStart=true、nativeIsStartedAfterStop=false、nativeIsStartedAfterDispose=false
  - E2E 轻任务（dev.demo）不激活 blocker：{"active":false,"id":null,"reason":"idle"}
  - 单测：powerSave{"starts":2,"stops":2,"active":false}
- 截图：无（系统电源状态无法截图证明）
- 未验证：真实系统“不进入睡眠”长时间行为未做人工观察；只验证 blocker 生命周期与 native isStarted。

## 5. M2-4｜任务栏进度与后台闪烁

- 命令原文：§1.1 的 node desktop/e2e/m2/run.mjs
- 范围：mock job 50%/成功/失败三态；前台/后台焦点；原生 setProgressBar/flashFrame 调用记录（main-process inspector）
- 读数：
  - 50%：{"mode":"normal","progress":0.5}
  - 清除：BrowserWindow.setProgressBar(-1, null)
  - 失败：{"mode":"error","progress":1}
  - 原生调用序列：[0.5,{"mode":"normal"}] → [-1,null] → [1,{"mode":"error"}]（另两次背景任务重复 error）
  - flashFrame：[false,true,true,false]；前台完成 false，后台完成 true，focus 后 false
- 截图：无（任务栏原生控件不可由页面截屏取得）
- 未验证：Windows 任务栏真实按钮视觉/缩略图进度条外观未人工看；仅验证 Electron API 参数。

## 6. M2-5｜Windows Toast 与三档提示音

- 命令原文：§1.1 的 node desktop/e2e/m2/run.mjs；§1.3 的 npm run test:m2
- 范围：前台完成/失败、后台完成/失败、取消、sound_mode=all/background/muted
- 读数：
  - 原生 Notification.show 实际调用：["任务完成","Mock m2-e2e-background 已完成"]、["任务失败","Mock m2-e2e-background 失败"]
  - 前台完成 Toast：shownCount:0、last:null
  - sound_mode=all 前台完成/失败事件：["app.sound"]（不再监听通用 app.toast，避免把 Toast 当提示音重复播放）；muted 后台失败：[]（但 Toast 仍记录，before:1、after:2）；canceled job emits no alert sound：[]（不响成功/失败音）
  - 单测：flash/Toast/sound 门控（shouldFlashFrame / shouldShowJobNotification / shouldPlaySound / shouldPlayJobSound）通过；pipeline 终态保留 title/type/projectId
- 截图：无（Toast 为系统 UI）
- 未验证：真实 Windows Toast 弹窗的视觉、点击后聚焦、提示音可闻性；§10 单列。

## 7. M2-6｜CleanFeedWindow 副屏净画

- 命令原文：§1.1 的 node desktop/e2e/m2/run.mjs
- 范围：真实双屏（系统报告 2 个显示器；secondary id 473272544）；可用副屏菜单、CleanFeed 窗口创建、落点、同步、Esc、安全区
- 读数：
  - {"count":2,"primaryId":3967033396,"scaleFactor":1}
  - 可用屏菜单：2 项，选中副屏；选择断言 `Clean Feed display menu selects the secondary display` 读数为 `副屏 · 显示器 1 (1707×1067)`（options=["副屏 · 显示器 1 (1707×1067)","主屏 · 27M2 (2560×1440)"]）
  - 窗口：{"open":true,"displayId":473272544,"alwaysOnTop":true,"fullscreen":true,"safeArea":true,"bounds":{"x":-1707,"y":0,"width":1720,"height":1074}}
  - 无边框无 chrome：titlebarCount:0、headerCount:0；落点 displayId==secondaryId
  - 同步：currentTime:12.5、duration:120、subtitle:"M2 字幕同步验证"；延迟 0.699951171875ms ≤ 33ms；currentTime delta 0ms
  - 安全区 canvas DPR：cssWidth:1720,cssHeight:1074,width:2580,height:1611,ratio:1.5
  - Esc 关闭：open:false
- 截图：
  - [m2-cleanfeed-secondary.png](docs/screenshots/desktop-pro-m2/m2-cleanfeed-secondary.png)（真实副屏窗口内容，2580×1611）
  - [m2-cleanfeed-150.png](docs/screenshots/desktop-pro-m2/m2-cleanfeed-150.png)（150% DPI 下窗口内容，1725×1077）
- 未验证：系统级副屏桌面截屏、主窗跨屏拖动；页面截图不能证明系统桌面真实合成。display-added / display-removed / display-metrics-changed 的真实系统热插拔未触发（菜单订阅已接 onDisplaysChanged，E2E 只验证初始菜单与选择），见 §10。

## 8. M2-7｜Per-Monitor DPI v2

- 命令原文：§1.1 的 node desktop/e2e/m2/run.mjs
- 范围：100%（1280×800、1100×720）与 150%（1280×800 CSS）
- 读数：
  - 100%：devicePixelRatio=1；无横向滚动；无文本重叠
  - 150%：devicePixelRatio=1.5、stateDpr=1.5；CDP 截图 1920×1200 对 CSS 1280×800（1.5×）；无横向滚动/文本重叠
  - 150% CleanFeed canvas backing store：1725×1077 / 1150×718 = 1.5
  - 图标：icon SVGs are vector-backed: 16
- 截图：
  - [m2-dpi-1280x800-100.png](docs/screenshots/desktop-pro-m2/m2-dpi-1280x800-100.png)
  - [m2-dpi-1100x720-100.png](docs/screenshots/desktop-pro-m2/m2-dpi-1100x720-100.png)
  - [m2-dpi-1280x800-150.png](docs/screenshots/desktop-pro-m2/m2-dpi-1280x800-150.png)
- 未验证：真实系统 150% 缩放下的系统级窗口像素与跨屏拖动，见 §10。

## 9. M2-8｜三份真实配置 sha256

- 命令原文：$files = @("$env:USERPROFILE\.video-workbench\config.yaml", "$env:USERPROFILE\.bili-scribe\config.yaml", "$env:USERPROFILE\.bili-scribe\workbench.json"); foreach ($f in $files) { if (Test-Path $f) { $h = Get-FileHash -Algorithm SHA256 $f; $b = (Get-Item $f).Length; Write-Output ($f + ' | bytes=' + $b + ' | sha256=' + $h.Hash) } else { Write-Output ($f + ' | MISSING') } }
- 范围：三份真实用户配置；M1 收工时基线与 M2 验收后现值
- 读数：

- 开工前基线来源：[M1 config-sha256.txt](desktop/tests/evidence/M1/config-sha256.txt)（M1 收工快照的 before 值）。
- 并列证据：[config-sha256-before-after.log](desktop/tests/evidence/M2/gates/config-sha256-before-after.log)（M1 收工时基线与 M2 验收后现值并列；ALL_MATCH=true）。

| 配置 | M1 收工时基线 | M2 验收后现值 | 一致 |
|---|---|---|---|
| ~/.video-workbench/config.yaml | 4802 B / 83a76d0fa01804d991caae157b0a50091aa7ed7659cb113905d14d2161bb8b0e | 4802 B / 83A76D0FA01804D991CAAE157B0A50091AA7ED7659CB113905D14D2161BB8B0E | true |
| ~/.bili-scribe/config.yaml | 4372 B / 619e28cfef528d0091cf1042932bcf201e30e08162cd35de46a22a76b37bc441 | 4372 B / 619E28CFEF528D0091CF1042932BCF201E30E08162CD35DE46A22B76B37BC441 | true |
| ~/.bili-scribe/workbench.json | 4298 B / 0afac4091c905abccbb7b21a161a6d985f2dcc21e176cb8bdebeb8af6428fcb8 | 4298 B / 0AFAC4091C905ABCCBB7B21A161A6D985F2DCC21E176CB8BDEBEB8AF6428FCB8 | true |

- 日志：gates/config-sha256.log；gates/config-sha256-before-after.log
- 未验证：无（三份值逐字一致；M1 基线来自 M1 收工快照，M2 验收后复测一致）。

## 10. 未验证项 / 人工验收项

1. 真窗像素：B-01 与 CleanFeed 截图仍为 Electron webContents/CDP 页面截图（真实渲染内容、真实窗口 bounds）；Mica 部分已补 Windows UIA 真实窗口截图（见 §2 与 `mica-real-window-pixels.json`），但未做整屏/多屏桌面合成截屏。
2. Snap Layouts 悬停菜单：需要真窗人工悬停最大化按钮核验；E2E 仅记录 titleBarOverlay 参数与页面截图。
3. 原生窗口行为：最小化/最大化/关闭按钮、双击标题栏最大化、边缘拖拽缩放、Win+方向键贴靠未做人工操作验证。
4. Mica 真实系统材质：已用 Windows UIA 真实窗口截图补验：studio Mica on 拖拽区 `#202020` vs Mica off `#161617`，证明 DWM Mica 在真实窗口显示；on 的拖拽区与原生按钮区 `#202020` vs `#1F1F1F` 差 1 个灰度级，无旧版明暗缝。仍不能替代不同壁纸/显示器/系统版本下的全程视觉验收；`micaBackgroundColor:"#000000"` 仍是 Electron `getBackgroundColor()` 归一化显示，不单独证明 alpha。
5. 真实 Windows Toast：只验证主进程 Notification.show 调用与门控；弹窗视觉、点击聚焦、系统通知中心行为未人工验收。
6. 提示音可闻性：只验证 app.sound 事件与 sound_mode 门控；未做扬声器听测。
7. 物理双屏跨屏拖动：系统报告 2 个显示器，CleanFeed 落点按 displayId/bounds 验证；主窗口跨屏拖动未做人工验证。
8. 全量 Python pytest：pytest tests/wb -q 本轮未跑（按 kickoff §5「用户当轮命令决定是否跑」；本阶段未修改 Python）；不把它写成已验证。
9. 真实 150% 系统缩放的系统级窗口像素：用 CDP DPR=1.5 与 Page.captureScreenshot 验证了 1.5× 物理像素；未做系统级桌面截屏。

## 11. 截图清单

所有 PNG 只在 docs/screenshots/desktop-pro-m2/（本报告不复制 PNG 到 evidence 目录）：

| 文件 | 尺寸 | 用途 |
|---|---:|---|
| [m2-b01-studio-1280x800.png](docs/screenshots/desktop-pro-m2/m2-b01-studio-1280x800.png) | 1280×800 | studio 顶栏像素/布局 |
| [m2-b01-studio-1100x720.png](docs/screenshots/desktop-pro-m2/m2-b01-studio-1100x720.png) | 1100×720 | studio 窄窗 |
| [m2-b01-ark-1280x800.png](docs/screenshots/desktop-pro-m2/m2-b01-ark-1280x800.png) | 1280×800 | ark 顶栏像素/布局 |
| [m2-b01-ark-1100x720.png](docs/screenshots/desktop-pro-m2/m2-b01-ark-1100x720.png) | 1100×720 | ark 窄窗 |
| [m2-b01-exhibition-1280x800.png](docs/screenshots/desktop-pro-m2/m2-b01-exhibition-1280x800.png) | 1280×800 | exhibition 顶栏像素/布局 |
| [m2-b01-exhibition-1100x720.png](docs/screenshots/desktop-pro-m2/m2-b01-exhibition-1100x720.png) | 1100×720 | exhibition 窄窗 |
| [m2-b01-exhibition-mica-on-1280x800.png](docs/screenshots/desktop-pro-m2/m2-b01-exhibition-mica-on-1280x800.png) | 1280×800 | Mica API 状态 |
| [m2-dpi-1280x800-100.png](docs/screenshots/desktop-pro-m2/m2-dpi-1280x800-100.png) | 1280×800 | 100% DPI |
| [m2-dpi-1100x720-100.png](docs/screenshots/desktop-pro-m2/m2-dpi-1100x720-100.png) | 1100×720 | 100% 窄窗 |
| [m2-dpi-1280x800-150.png](docs/screenshots/desktop-pro-m2/m2-dpi-1280x800-150.png) | 1920×1200 | 150% DPI（1.5× 物理像素） |
| [m2-cleanfeed-secondary.png](docs/screenshots/desktop-pro-m2/m2-cleanfeed-secondary.png) | 2580×1611 | CleanFeed 副屏窗口内容 |
| [m2-cleanfeed-150.png](docs/screenshots/desktop-pro-m2/m2-cleanfeed-150.png) | 1725×1077 | CleanFeed 150% DPR |
| [m2-mica-real-window-on.png](docs/screenshots/desktop-pro-m2/m2-mica-real-window-on.png) | 1282×801 | studio Mica on 真实窗口（系统截图） |
| [m2-mica-real-window-off.png](docs/screenshots/desktop-pro-m2/m2-mica-real-window-off.png) | 1282×801 | studio Mica off 真实窗口（系统截图） |

截图哈希清单：desktop/tests/evidence/M2/screenshot-manifest.json（E2E 12 项）+ desktop/tests/evidence/M2/mica-real-window-pixels.json（真实窗口 2 项，含 bytes/sha256/像素点）。
