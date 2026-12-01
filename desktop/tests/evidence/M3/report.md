# M3 桌面端 E2E 验收报告（VideoWorkbench Desktop Pro 重设计）

- 生成时间：2026-12-01T12:44:25.963Z（与 `e2e-metrics.json` 的 `generatedAt` 逐字相同）
- 被测包：`desktop/dist`（renderer `assets/index-NfrkuTo-.js` 829.17 kB / `assets/index-BEAq9WRV.css` 174.03 kB，本轮按 lead 的停靠态换行 CSS 重新构建）
- 运行方式：playwright-core 1.65.1 `_electron` 启动**真 Electron**（`node_modules/electron/dist/electron.exe`），窗口 1280×800
- 结论：**PASS** —— 72 条断言全绿、0 失败、0 BLOCKED、`consoleErrors=0`、截图 20 张
- 产品缺陷记录：3 条，全部由 lead 在 `desktop/src` 修复并复验转绿 —— ①D7 浮窗层级压过布局菜单（§8.1）；②顶栏阶段轨被 `overflow:hidden` 裁掉最后 1–2 个 tab（§8.1）；③①的修法 `flex:0 1 auto` 带来的窄窗省略号（§8.2）。每条都留了修复前 / 修复后的原始读数。本轮（停靠态分类条换行 CSS + 新增 H 组重放断言 + 新增 C1b 读数）**未发现新缺陷**

## 1. 命令与退出码

| 命令 | 退出码 | 关键读数 |
|---|---|---|
| `npm run build` | **0** | `dist/assets/index-NfrkuTo-.js 829.17 kB │ gzip: 226.96 kB`、`dist/assets/index-BEAq9WRV.css 174.03 kB │ gzip: 17.77 kB`、`✓ built in 424ms` |
| `node e2e/m3/run.mjs` | **0** | `[m3-e2e] VERDICT PASS checks=72 failed=0 consoleErrors=0 screenshots=20` |
| `node e2e/m3/unit-checks.mjs` | **0** | `ok=51 red=0` |
| `npm run test:m2` | **0** | `{"ok":true,"aggregate":{"empty":"none","single":"normal","multi":"normal","failed":"error","paused":"paused"},…}` 全文见 §1.1 |
| `npm run smoke` | **0** | `{"ok":true,"errors":[],…}`，12 项 `checks` 全 `true` 全文见 §1.1 |

### 1.1 两条壳层自测的原始读数（本轮现跑）

`npm run test:m2`（`build:electron` + `electron/m2-selftest.cjs`）→ `M2_EXIT=0`：

```json
{"ok":true,"aggregate":{"empty":"none","single":"normal","multi":"normal","failed":"error","paused":"paused"},"heavy":{"pipelineRun":true,"subtitleTranslate":true,"pausedHeavy":false,"runningHeavy":true},"powerSave":{"starts":2,"stops":2,"active":false},"sound":{"canceled":false,"succeeded":true},"pipeline":{"title":"项目 A","type":"pipeline.run","projectId":"project-1"},"titleBar":{"height":64,"systemDark":"studio","systemLight":"exhibition","themeSource":{"studio":"dark","ark":"dark","exhibition":"light","system":"system"},"transparentWindow":"#0000"},"cleanFeed":{"moved":true,"kept":false}}
```

`npm run smoke`（`npm run build` + `electron/run-electron.cjs . --smoke`）→ `SMOKE_EXIT=0`，结果落 `desktop/.smoke/smoke.json`：

```json
{"ok":true,"errors":[],"checks":{"appInfoOk":true,"firstRangeStatus206":true,"rangeProbe206":true,"rangeHeadersOk":true,"readyStateAtLeast2":true,"seekedToHalf":true,"unauthorized403":true,"smokeConfigIsolated":true,"appShellRendered":true,"m2ShellBridge":true,"netstatOk":true,"noTcpListeners":true},"m2Shell":{"overlayHeight":38,"nativeControlsWidth":144,"appUserModelId":"com.videoworkbench.desktop","singleInstanceLock":true,"themeOk":true,"micaThemeOk":true,"backgroundColor":"#161617"}}
```

（`m2Shell` 只摘了与本轮判据相关的键；完整对象还含 `bg` / `fg` / `overlayColor` / `overlaySymbolColor` / `micaBackgroundColor` / `micaBackgroundMaterial` / `displayCount` / `primaryScaleFactor` / `mockTaskbarMode` / `mockTaskbarProgress` / `completedTaskbarMode` / `powerSaveActive`。）

**这两条覆盖的是壳层与打包冒烟**：标题栏高度与主题投影、单实例锁、Named Pipe 桥、零 TCP 监听、`wb-media://` 的 Range 与 403 语义、冒烟配置隔离。它们**不覆盖**本报告的 9-tab 尺寸、布局三态、Dockview 重放等断言——那些只在 `run.mjs` 里，两者互补而非互替。

## 2. 隔离与「真实配置零写入」

启动前把真实配置**复制**到 `%TEMP%/wb-m3-e2e-*` 再改写 `storage.*` 指向该临时目录（`WB_CONFIG` 指向副本），sidecar 的 `workbench.json`／db／日志全部落在副本目录。运行前后对三个真实文件取 sha256 并逐字比对：

| 文件 | 运行前 sha256 | 运行后 sha256 | 一致 |
|---|---|---|---|
| `C:\Users\b1596\.video-workbench\config.yaml` | `83a76d0fa01804d991caae157b0a50091aa7ed7659cb113905d14d2161bb8b0e` | 同左 | ✅ |
| `C:\Users\b1596\.bili-scribe\config.yaml` | `619e28cfef528d0091cf1042932bcf201e30e08162cd35de46a22a76b37bc441` | 同左 | ✅ |
| `C:\Users\b1596\.bili-scribe\workbench.json` | `0afac4091c905abccbb7b21a161a6d985f2dcc21e176cb8bdebeb8af6428fcb8` | 同左 | ✅ |

## 3. A 组：七个阶段 tab 与 hash / data-stage 同步

| # | 阶段 | hash | `[data-stage]` | stageWrap | dock | 标题 | 状态栏 | `dv-groupview` |
|---|---|---|---|---|---|---|---|---|
| 1 | capture | `#/capture` | capture | capture | capture | 新建采集 | 新建采集 | 2 |
| 2 | library | `#/library` | library | library | library | 素材库 | 素材库 | 2 |
| 3 | subtitle | `#/subtitle` | subtitle | subtitle | subtitle | 字幕台 | 字幕台 | 2 |
| 4 | summary | `#/summary` | summary | summary | summary | 总结台 | 总结台 | 2 |
| 5 | clip | `#/clip` | clip | clip | clip | 切片台 | 切片台 | 2 |
| 6 | merge | `#/merge` | merge | merge | merge | 合并导出 | 合并导出 | 2 |
| 7 | publish | `#/publish` | publish | publish | publish | 发布 | 发布 | 2 |

另：`summary-mode` 的 `aria-pressed` 互斥（点第二个后只有它 `true`）通过。

## 4. B 组：9 个任务 Tab 零塌陷（浮窗 `.wb-float[data-panel=jobs]`）

浮窗停靠在默认位 `(120,96)`，逐个点开 9 个 tab，每点一次量一次盒子：

| tab | x | y | width | height |
|---|---|---|---|---|
| all | 120 | 96 | 720 | 520 |
| download | 120 | 96 | 720 | 520 |
| transcribe | 120 | 96 | 720 | 520 |
| subtitle | 120 | 96 | 720 | 520 |
| summary | 120 | 96 | 720 | 520 |
| clip | 120 | 96 | 720 | 520 |
| merge | 120 | 96 | 720 | 520 |
| export | 120 | 96 | 720 | 520 |
| system | 120 | 96 | 720 | 520 |

判据：9 次宽度全相等、9 次高度全相等、`width ≥ 560`、`height ≥ 440`（CSS 下限）——全部满足。

## 5. C 组：docked → floating → popout 三态

| 步骤 | 读数 |
|---|---|
| docked | `docked=true`，三面板 `[data-panel-mode]` 全为「区内停靠」 |
| floating | 浮窗盒 `{x:120,y:96,width:720,height:520}`，jobs=「主窗内浮动」，其余仍「区内停靠」 |
| popout | `BrowserWindow` 数 1 → **2**；副窗 URL `…/dist/index.html#/popout?panel=jobs`；`[data-testid=wb-popout-root][data-panel=jobs]` 可读 |
| 关闭副窗 | 窗口数回 1，三面板模式全部回落「区内停靠」 |
| docked 分类条（C1b，本轮新增） | 停靠态 `.wb-tabs` 条 `338×41`、**2 行**：前 8 个 tab 在 y=69，`system` 折到 y=89；`scrollWidth 338 == clientWidth 338`、`scrollHeight 40 == clientHeight 40`；9 个 tab 的 `getBoundingClientRect` 全部落在条内 |

停靠态分类条这条读数是本轮新增的，对应 lead 的 `.wb-panel-dock .wb-tabs { flex-wrap: wrap; height: auto; min-height: 28px; overflow: hidden }`（只作用于停靠态）：9 个 tab 在 338px 宽里一行放不下（每个 40px 加间距，单行约需 400px），改成换行后第 9 个 `system` 落到第二行，条高 **41**（两行 20px 的 tab），横向零滚动、纵向零裁切。上一轮没有量过停靠态条高，所以这里不给「换行前 → 换行后」的前后对比数，只给本轮实测值。

浮动态外框**不受这条 CSS 影响**：B 组 9 次量测仍是 `720×520`（§4），C 组「9 个 tab 切换后 width/height 全等」也仍绿（§4 表），所以「Tab 外框严格恒定」这条断言在浮动态照旧成立。

## 6. D 组：布局预设与自定义布局 CRUD

| 断言 | 读数 |
|---|---|
| D0 三个出厂预设均在菜单且只读 | `default/dual/review`，`data-layout-readonly=true` |
| D1 三预设三态互不相同 | default = 停靠/停靠/停靠；dual = 浮动/停靠/副窗；review = 副窗/浮动/停靠；`active_layout` 随应用落盘（rpc） |
| D2 default 覆盖被拒 | `layout-overwrite` `disabled=true`（`layout.error.readonly`） |
| D3 保存自定义布局 | `active=custom-mx4ouwuy-1lo`（id 每次随机，前缀恒为 `custom-`），`saved_layouts=["M3 自定义布局"]` |
| D4 拖动浮窗后覆盖 | 浮窗 `(120,96)→(20,136)`，覆盖后落盘 `storedX=20`、`mode=floating` |
| D5 重命名 | `saved_layouts=["M3 重命名布局"]` |
| D6 删除 | `saved_layouts=[]`、`active=default` |
| D7 浮窗压住布局菜单时菜单按钮可点 | 浮窗盒 `(829,96,720,520)` 覆盖按钮中心 `(1189.4,245)`；`elementFromPoint` 命中即按钮本身，`hitIsButton=true`、`hitInMenu=true`；菜单 `z-index=60`（`--z-modal`） |

### 6.1 H 组：应用布局预设会重放当前阶段的 Dockview 分割树（本轮新增断言）

四条判据：H1 初始 2 组 → H2 用真实拖拽造出**与默认不同**的树 → H3 点「单屏标准」后树被**真的重放**回去 → H4 重放后再拖分隔条并保存，落盘的 `clip` 树是**重放后的实时树**。

| # | 断言 | 读数 |
|---|---|---|
| H1 | clip 阶段初始 2 组 2 tab | `groups=2, tabs=2, titles=["候选切片","片段预览"]`，组宽 `[463,463]`，分隔条 1 条 |
| H2 | 拖右组 tab 进左组 → 合并成 1 组 2 tab | `groups=1, tabs=2, sashes=0`，两个 tab 的 x 变成 `[5,93]`（同一条 tab 条） |
| H3 | 应用「单屏标准」后分割树被重放 | `groups=2, tabs=[5,468], sashes=1`；右 tab 的 x=468 **恰好等于**左组右边界 468（`rightTabBackInRightHalf=true`） |
| H4 | 重放后再拖动并保存：落盘的是实时 2 组树 | 拖分隔条后实时组宽 `[523,403]`；落盘 `workspaces.clip` 的 leaf size `[523,403]`、`panels=["clip.candidates","clip.player"]` |

证据截图：`m3-layout-replay-merged-clip-1280x800.png`（合并态：1 组 2 tab）、`m3-layout-replay-restored-clip-1280x800.png`（重放后：2 组）。

**判别力**：不重放时 H3 会读到 `groups=1`（H2 造出的合并态会一直留着），而实测是 2 组、右 tab 回到 x=468、分隔条回来。H4 拦的是另一半——「重放期间把旧树回写」：若 `restoringRef` 的抑制窗口失效、保存时序列化的是合并态，`leaf` 只会有 1 个，size 也不会是 `[523,403]`。

**构造方式的一处替换（不是放宽断言）**：原计划「造 3 面板 split，再看面板数回 2」。3 面板在本产品里**造不出来**——每个阶段只有 2 个面板（`clip.candidates` / `clip.player`），Dockview 拖拽是**移动**而非复制，2 个面板无论怎么拖只会有「2 面板 2 组」或「2 面板 1 组」两种形态。因此改用等价的**结构差**（2 组 ↔ 1 组）来验：H3 断的是「树的结构被重放回默认」，这条在不重放时同样会红。3 面板以上的分割树重放仍未覆盖，记在 §12 第 11 条。

**H 组没做变异牙齿**：验证「把 `restoreLayout` 改坏就必红」需要改 `src/workspace/WorkspaceDock.tsx` 再重建 `dist`，产品源码不在本写者权限内，记在 §12 第 10 条。

## 7. E 组：合并导出通道顺序与剪映兼容提示

| order | channel | 文案（截断） |
|---|---|---|
| 0 | otio | 达芬奇 OTIO · 已检测到达芬奇，用「文件 → 导入 → 时间线」 |
| 1 | bundle | 通用降级包 · 素材 + 字幕 + 文案 + 说明，手动拖进任何剪… |
| 2 | jianying | 剪映草稿 · 已检测到剪映草稿箱，可以直接放进去 |

兼容提示逐字命中：`兼容提示：仅支持剪映 5.9.x 或 CapCut 国际版；大陆版 6.0+ 草稿已加密，优先推荐使用达芬奇 OTIO 或降级包。`

## 8. F 组：4 皮肤 × 2 视口 —— 顶栏阶段轨（本轮重点复验）

判据（三条全绿才算过）：① 整页无横向滚动（`documentElement.scrollWidth == clientWidth`）；② 7 个 tab 两两不重叠；③ 轨道不裁切（`rail.scrollWidth <= clientWidth + 1`）且每个 tab 文字自身不被裁切（`tab.scrollWidth <= clientWidth + 1`）。

| 皮肤 @ 视口 | rail scrollWidth / clientWidth | 被裁 tab（clipped） | 文字自裁（tabClip） | 重叠 | 整页横滚 | 截图 |
|---|---|---|---|---|---|---|
| studio @1280×800 | 451 / 451 | 无 | 无 | 无 | 无 | `m3-skin-studio-1280x800-stage-capture.png` |
| ark @1280×800 | 451 / 451 | 无 | 无 | 无 | 无 | `m3-skin-ark-1280x800-stage-capture.png` |
| exhibition @1280×800 | 451 / 451 | 无 | 无 | 无 | 无 | `m3-skin-exhibition-1280x800-stage-capture.png` |
| system @1280×800 | 451 / 451 | 无 | 无 | 无 | 无 | `m3-skin-system-1280x800-stage-capture.png` |
| studio @1100×720 | 451 / 451 | 无 | 无 | 无 | 无 | `m3-skin-studio-1100x720-stage-capture.png` |
| ark @1100×720 | 451 / 451 | 无 | 无 | 无 | 无 | `m3-skin-ark-1100x720-stage-capture.png` |
| exhibition @1100×720 | 451 / 451 | 无 | 无 | 无 | 无 | `m3-skin-exhibition-1100x720-stage-capture.png` |
| system @1100×720 | 451 / 451 | 无 | 无 | 无 | 无 | `m3-skin-system-1100x720-stage-capture.png` |

读法：8/8 组合 `rail.scrollWidth == rail.clientWidth`（451/451）、`clipped` 全空、`tabClip` 全空、7 个 tab 两两不重叠、`documentElement` 零横滚；1100 级窗口下轨道也不再被压缩（451 就是 7 个 tab 的自然总宽），因此省略号兜底一次都没触发。

### 8.2 1100×720 下阶段标签被 ellipsis 截断（已修复并复验）

判据改成量**内层 `.wb-stage-tab__label`** 的 `scrollWidth / clientWidth`（外层 button 带 ellipsis 兜底，它的 scrollWidth 永远不会溢出，量 button 会得到假绿——本轮就是这么先绿后红的，见文末说明）。

| 皮肤 @1100×720 | capture 新建采集 | library 素材库 | subtitle 字幕台 | summary 总结台 | clip 切片台 | merge 合并导出 | publish 发布 |
|---|---|---|---|---|---|---|---|
| studio | 48 / **44** ✗ | 36 / **33** ✗ | 36 / **33** ✗ | 36 / **33** ✗ | 36 / **33** ✗ | 48 / **44** ✗ | 24 / **22** ✗ |
| ark | 48 / **46** ✗ | 36 / **34** ✗ | 36 / **34** ✗ | 36 / **34** ✗ | 36 / **34** ✗ | 48 / **46** ✗ | 24 / 23 ✓ |
| exhibition | 48 / **43** ✗ | 36 / **32** ✗ | 36 / **32** ✗ | 36 / **32** ✗ | 36 / **32** ✗ | 48 / **43** ✗ | 24 / **22** ✗ |
| system | 48 / **46** ✗ | 36 / **34** ✗ | 36 / **34** ✗ | 36 / **34** ✗ | 36 / **34** ✗ | 48 / **46** ✗ | 24 / 23 ✓ |

（格式：文字所需宽度 / 实际可用宽度；✗ = 触发 ellipsis，截图里显示成「新建采…」「合并导…」「发…」）

- 缺口很小：**每处只差 1–5px**，最紧的是 exhibition 的 capture/merge（48 需要 / 43 可用）。
- 成因：阶段轨可用宽 416–435px，而 7 个 tab 的自然总宽是 451px，缺 16–35px；`flex: 0 1 auto` 把这 16–35px 平均压到 7 个 tab 上（每个少 2–5px），刚好跨过文字的整数边界，于是 7 个标签**全部**进 ellipsis。

**修复（lead，`desktop/src/styles/workspace.css` 末尾、`.wb-topbar__reserve` 之后）**：

```css
@media (max-width: 1180px) {
  .wb-topbar__brand > span { display: none }   /* 让出品牌文字，只留图标 */
  .wb-project__trigger { max-width: 240px }
}
```

**复验读数（修复后，同一套断言、未放宽）**：

| 皮肤 @1100×720 | rail scroll / client | capture | library | subtitle | summary | clip | merge | publish | tabClip |
|---|---|---|---|---|---|---|---|---|---|
| studio | **451 / 451** | 48/48 | 36/36 | 36/36 | 36/36 | 36/36 | 48/48 | 24/24 | 空 |
| ark | **451 / 451** | 48/48 | 36/36 | 36/36 | 36/36 | 36/36 | 48/48 | 24/24 | 空 |
| exhibition | **451 / 451** | 48/48 | 36/36 | 36/36 | 36/36 | 36/36 | 48/48 | 24/24 | 空 |
| system | **451 / 451** | 48/48 | 36/36 | 36/36 | 36/36 | 36/36 | 48/48 | 24/24 | 空 |

修复前 7 个标签各差 1–5px（§8.2 上半张表），修复后每个 label 的 `scrollWidth == clientWidth` 逐字相等、`tabClip` 为空 —— **省略号一次都没触发**，轨道可用宽度已经大于自然总宽（451），`flex:0 1 auto` 不再需要收缩。截图里 1100 级顶栏已无品牌文字，7 个标签全称显示（`m3-skin-*-1100x720-stage-capture.png` 四张已重拍）。

### 8.1 两条产品缺陷：修复前 → 修复后

**缺陷 1（D 组）：浮窗层级压过布局菜单，菜单按钮收不到指针事件**

| 项 | 修复前 | 修复后 |
|---|---|---|
| `.wb-project__list` z-index | `50`（`--z-popover`，与 `.wb-float-layer` 同层，DOM 在后者赢） | `60`（`--z-modal`） |
| `elementFromPoint(按钮中心)` | `wb-panel__body → wb-panel → wb-float__body → wb-float → wb-float-layer`（`hitIsButton=false`） | 命中 `layout-overwrite` 自身（`hitIsButton=true`） |
| 连带症状 | `page.click('[data-testid=layout-overwrite]')` 25s 超时，D 组后续步骤全部跳过（「布局组执行完成」红） | 无超时；D0–D7 全绿 |

**缺陷 2（F 组）：顶栏阶段轨 `overflow:hidden` 把最后 1–2 个阶段 tab 裁掉**

| 皮肤 @ 视口 | 修复前 rail（scroll/client） | 修复前被裁 | 修复后 rail（scroll/client） | 修复后被裁 |
|---|---|---|---|---|
| studio @1280×800 | 585 / 578 | publish 7.48px | 451 / 451 | 无 |
| ark @1280×800 | 585 / ≥584（当时已过，余量 <1px） | 无 | 451 / 451 | 无 |
| exhibition @1280×800 | 585 / 574 | publish 11.41px | 451 / 451 | 无 |
| system @1280×800 | 585 / ≥584（当时已过） | 无 | 451 / 451 | 无 |
| studio @1100×720 | 585 / 457 | merge 58.00px、publish 128.20px | 419 / 419 | 无 |
| ark @1100×720 | 585 / 472 | merge 42.86px、publish 113.06px | 435 / 435 | 无 |
| exhibition @1100×720 | 585 / 441 | merge 74.70px、publish 144.91px | 416 / 416 | 无 |
| system @1100×720 | 585 / 479 | merge 36.33px、publish 106.53px | 434 / 434 | 无 |

修复手段（lead 在 `desktop/src`）：删掉阶段 tab 的 01–07 序号、`padding-inline` 收到 `--gap-1`、`.wb-stage-tab` 加 `flex:0 1 auto; min-width:0`、`.wb-stage-tab__label` 加 ellipsis 兜底。轨道内容 585 → 451（@1280 减 134px；@1100 由 flex 收缩再减 32–69px），最紧的 exhibition@1100 也从溢出 144.91px 变成余量 25px（441−416）。

**这条已修复并复验**：8/8 组合 `rail.scrollWidth == rail.clientWidth`、`clipped` 全空。**但同一个 `flex:0 1 auto` 让 1100×720 下的标签进了 ellipsis**——那是另一条问题，已由 lead 的窄窗让位规则修掉，见 §8.2（已修复并复验）。

## 9. G 组：截图（20 张，本轮全部重拍；含 H 组合并态/重放态两张）

本轮 `run.mjs` 重拍 **20 张**（新增 H 组的合并态与重放态两张）。与上一轮相比：**除 popout 副窗那张（720×520，20369B，字节未变）以外，其余 19 张字节数全部变化**——停靠态分类条改成换行后条高 28→41，凡截图里含停靠 jobs 面板的都跟着变了；1100×720 那 4 张另外还叠着品牌文字隐藏、标签全称显示的变化。

| # | 文件 | 尺寸 | 字节 |
|---|---|---|---|
| 1 | `docs/screenshots/desktop-pro-m3/m3-stage-1-capture-studio-1280x800.png` | 1280×800 | 85425 |
| 2 | `docs/screenshots/desktop-pro-m3/m3-stage-2-library-studio-1280x800.png` | 1280×800 | 84243 |
| 3 | `docs/screenshots/desktop-pro-m3/m3-stage-3-subtitle-studio-1280x800.png` | 1280×800 | 84094 |
| 4 | `docs/screenshots/desktop-pro-m3/m3-stage-4-summary-studio-1280x800.png` | 1280×800 | 85669 |
| 5 | `docs/screenshots/desktop-pro-m3/m3-stage-5-clip-studio-1280x800.png` | 1280×800 | 84110 |
| 6 | `docs/screenshots/desktop-pro-m3/m3-stage-6-merge-studio-1280x800.png` | 1280×800 | 126956 |
| 7 | `docs/screenshots/desktop-pro-m3/m3-stage-7-publish-studio-1280x800.png` | 1280×800 | 83799 |
| 8 | `docs/screenshots/desktop-pro-m3/m3-state-docked-studio-1280x800.png` | 1280×800 | 85669 |
| 9 | `docs/screenshots/desktop-pro-m3/m3-state-floating-studio-1280x800.png` | 1280×800 | 95605 |
| 10 | `docs/screenshots/desktop-pro-m3/m3-state-popout-jobs-720x520.png` | 720×520 | 20369 |
| 11 | `docs/screenshots/desktop-pro-m3/m3-layout-replay-merged-clip-1280x800.png` | 1280×800 | 82386 |
| 12 | `docs/screenshots/desktop-pro-m3/m3-layout-replay-restored-clip-1280x800.png` | 1280×800 | 93768 |
| 13 | `docs/screenshots/desktop-pro-m3/m3-skin-studio-1280x800-stage-capture.png` | 1280×800 | 85967 |
| 14 | `docs/screenshots/desktop-pro-m3/m3-skin-ark-1280x800-stage-capture.png` | 1280×800 | 85246 |
| 15 | `docs/screenshots/desktop-pro-m3/m3-skin-exhibition-1280x800-stage-capture.png` | 1280×800 | 86381 |
| 16 | `docs/screenshots/desktop-pro-m3/m3-skin-system-1280x800-stage-capture.png` | 1280×800 | 86149 |
| 17 | `docs/screenshots/desktop-pro-m3/m3-skin-studio-1100x720-stage-capture.png` | 1100×720 | 82821 |
| 18 | `docs/screenshots/desktop-pro-m3/m3-skin-ark-1100x720-stage-capture.png` | 1100×720 | 82119 |
| 19 | `docs/screenshots/desktop-pro-m3/m3-skin-exhibition-1100x720-stage-capture.png` | 1100×720 | 83221 |
| 20 | `docs/screenshots/desktop-pro-m3/m3-skin-system-1100x720-stage-capture.png` | 1100×720 | 83002 |

## 10. 纯函数单测（`e2e/m3/unit-checks.mjs`，不依赖 Electron）

`node e2e/m3/unit-checks.mjs` → **`ok=51 red=0`，EXIT=0**。覆盖：

- `src/layout/viewport.ts` `clampFloatToViewport`：正常矩形原值 / 左上收 0 / 右下压到 `viewport-64` / 尺寸抬到 560×440 / 超视口压回视口 / 视口 0×0 不抛且给下限（6 条）
- `src/panels/FloatingPanel.tsx` `resizeRect`/`moveRect`/`FLOAT_MIN_*`：e/w/n/s/se/nw 六向、两向收缩到下限、平移不改尺寸（10 条）
- `src/panels/NleDeliveryPanel.tsx` `orderNleChannels`/`resolveDefaultChannel`/`NLE_CHANNEL_ORDER`：后端顺序改前端顺序、未知通道排尾、缺通道、空数组、不改入参、默认回落 otio（11 条）
- `src/workspace/WorkbenchShell.tsx` `enforceSinglePopout`：两 popout 只留 keep、未指定留第一个、三 docked 不变、keep 指向非 popout、不改入参（5 条）
- `shared/path-utils.ts`：`isWindowsPath` 四例、`truncatePathMiddle` 短路径/超长/下限 12、`pathBasename` 三例、`pathDirname` 五例（19 条）

**含 JSX 的 .tsx 不能直接 `import`**，处理方式：从源文件按「声明前缀 + 配对花括号」切出**逐字切片**，拼成 `%TEMP%` 下临时 `.ts` 再 import，并用 `source.indexOf(chunk) === source.lastIndexOf(chunk)` 证明该段在源文件唯一出现、临时文件内容与切片拼接**逐字节回读一致**（`FloatingPanel`/`NleDeliveryPanel`/`WorkbenchShell` 三份各有一条回读断言）。`enforceSinglePopout` 的 `PANEL_IDS` 从真源 `src/panels/types.ts` import，并另有一条断言钉住该常量仍是 `jobs/history/exportQueue`。

**牙齿（`%TEMP%` 镜像副本，不动仓库）**：把 5 个源文件复制成镜像树后各注入一处变异（`MIN_VISIBLE_OVERLAP 64→65`、`pathDirname` 无父级返回 `"."`、`resizeRect` 去掉下限、`NLE_CHANNEL_ORDER` 顺序反转、`enforceSinglePopout` 的 keep 判定去掉「必须是 popout」），同一份脚本跑出 **`ok=43 red=8`、EXIT=1**，8 条红分别落在被改的 5 个模块上；未变异的同一镜像树为 `ok=51 red=0`。

## 11. 脚本自身的两处修正（避免把假绿当结论）

lead 修完产品侧后第一次跑，F 组 8 条「文字未被自身裁切」是绿的；但**截图里明明白白写着「新建采…」**。查下来是判据量错了对象：原来量的是外层 `[data-stage-tab]` 的 `scrollWidth/clientWidth`，而 ellipsis 加在内层 `.wb-stage-tab__label` 上，外层有 `overflow:hidden` 兜底，它的 `scrollWidth` 永远等于 `clientWidth` ⇒ 这条断言在修完产品后变成恒真。

改法是把判据指向内层 label（`label.scrollWidth > label.clientWidth + 1`），断言**没有放宽也没有删**，改完当场变红 4 条（§8.2）。原读数与截图都保留在 `e2e-metrics.json` 的 `readings.matrix[].tabs[].label` 里。

**第二条（脚本适配，不是产品缺陷）**：本轮第一次跑 `npm run smoke` 时 `SMOKE_EXIT=1`、`checks.appShellRendered=false`。原因在冒烟脚本自己：`electron/smoke-runner.ts` 的 `captureAppShell` 用 `loadFile(indexHtml)` 打开渲染进程，**没带 hash**；而 M3 之后无 hash 的入口就是工作台（`#/`），脚本却去等 `[data-testid="rpc-button"]` / `.facts--backend` 这两个只存在于 `#/showcase` 页面的节点。改成 `loadFile(indexHtml, { hash: "/showcase" })` 之后 12 项全 `true`（§1.1）。这条记在**脚本适配路由变更**，不进 §8 的产品缺陷表。

## 12. 未验证到的

1. **`GlobalPanelHost` / `FloatingPanel` / `NleDeliveryPanel` 的 React 渲染逻辑本身没有单测**：含 JSX，Node 不能 import（type-stripping 不支持 .tsx）。这部分只由 `run.mjs` 的 B 组（9 tab 尺寸）、C 组（三态切换）、E 组（通道渲染）在真 Electron 里覆盖；纯函数那一半已由 §10 覆盖。
2. **`readViewport()` 的浏览器分支没在单测里跑**：Node 下 `typeof window === "undefined"`，只走到 0 尺寸分支。真实视口分支由 `run.mjs` F 组的 8 个组合覆盖。
3. **`electron/platform/bounds.ts` 的 `clampBoundsToWorkArea`（副窗跨屏回笼）没有单测**：需要 Electron 运行时。本轮只验到「副窗能开、URL 带 `#/popout?panel=jobs`、关窗后回落停靠」，没有拔掉显示器或改 DPI 复现断屏场景。
4. **只在 Windows / 单显示器 / 100% 缩放下跑过**：1100×720 是用 `win.setContentSize` 缩窗口得到的，不是真改显示器分辨率或 DPI 缩放；200% 缩放下顶栏是否仍不裁切未验。
5. **皮肤只验了 `studio / ark / exhibition / system` 四套**：`[data-skin]` 值确认已切换，但皮肤专属的图标/字体差异没做像素级比对。
6. **持久化只验到 `app.desktop_prefs.get` 的 rpc 回读**：没有重启 Electron 再读一次，所以「重启后自定义布局仍在」这一条没验；删除/重命名/覆盖都只在同一次会话内回读。
7. **任务面板 9 个 tab 只验了「盒子不塌陷」**：每个 tab 内部的数据加载、空态/错误态、真实任务提交未验（本轮不发真任务，避免写真实库）。
8. **`consoleErrors=0` 只覆盖渲染进程 console 与 pageerror**：主进程 stderr 里的 sidecar 警告没有纳入判据。
9. **D7 只验了「按钮可被命中」**：真正点下去之后的覆盖结果由 D4 覆盖（拖动→覆盖→落盘），但 D7 场景本身没有执行点击（避免改变 D4 已断言的落盘状态）。
10. **H 组没有变异牙齿**：验证「不重放就必红」需要改 `src/workspace/WorkspaceDock.tsx` 再重建 `dist`，产品源码不在本写者权限内（只写 `e2e/m3`、`tests/evidence/M3`、`docs/screenshots/desktop-pro-m3`）。判别力靠 H2/H3 的读数差（§6.1），不是靠改坏再跑一遍。
11. **Dockview 的 3 面板以上分割树没覆盖**：每阶段只有 2 个面板、拖拽是移动不是复制，造不出第 3 个面板；H 组用「2 组 ↔ 1 组」的结构差代替，3 个以上面板的重放未验。
12. **H4 只验了「保存时序列化的树」**：落盘对象是 `app.desktop_prefs` 的 `saved_layouts`，没有重启 Electron 再读一次（同第 6 条的持久化边界）。

## 13. 复核补修与终验记录（2026-12-01T13:15:15.609Z）

复核 M3 截图与产物时发现 1 项 P1 与 2 项 P2 瑕疵，已就地修复并全量复跑：

1. **P1｜Exhibition 浅色皮肤下 Dockview 标签栏发黑**：`WorkspaceDock.tsx` 未给 `<DockviewReact>` 传 `theme`，导致 `dockview-react@8.11.0` 在内层注入 `dockview-theme-abyss` 遮蔽 `.wb-dock` 的 `--dv-*` 变量；且 `dockview-theme.css` 的 `--dv-separator-border` 误写为 `1px solid var(--line)`（Dockview 期望纯色值）。已改为传入 `WB_DOCK_THEME = { name: "wb-tokens", className: "wb-dock-theme" }`、移除 `dockview-theme-dark`、修正 `--dv-separator-border: var(--line)`，并在 `e2e/m3/run.mjs` F 组新增 8 条「`.dv-tabs-and-actions-container` computed backgroundColor 等于当前皮肤 `--panel-2`」回归断言。
2. **P2｜NLE 交付卡片居中错位 & `resolveDefaultChannel` 未接线**：`workspace.css` 给 `.wb-nle__card` 补 `text-align: left; width: 100%` 及弹性体列；`NleDeliveryPanel.tsx` 接入 `resolveDefaultChannel(result?.default_channel)`。
3. **终验读数**（`dist/assets/index-DeUaEwyA.js` 829.33 kB / `index-4wXkMG-w.css` 174.11 kB）：
   - `npm run typecheck` → EXIT=0
   - `npm run build` → EXIT=0（`✓ built in 472ms`）
   - `node e2e/m3/unit-checks.mjs` → `ok=51 red=0`（EXIT=0）
   - `npm run test:m2` → `ok=true`（EXIT=0）
   - `check_colors.py --root desktop/src` & `--root desktop/electron` → 均为 0 命中（EXIT=0）
   - `npm run smoke` → EXIT=0
   - `node e2e/m3/run.mjs` → `[m3-e2e] VERDICT PASS checks=80 failed=0 consoleErrors=0 screenshots=20`（Exhibition / System 标签栏 `rgb(242, 242, 238)`、Studio `rgb(38, 38, 41)`、Ark `rgb(24, 27, 30)` 均逐字匹配 `--panel-2`；三份真实配置前后 sha256 一致；20 张截图全部重拍并肉眼复核）
