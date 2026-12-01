# M4 收口证据包｜单测 + 真窗 E2E + 三皮肤双视口 + 跨里程碑 M3 回归

- 分支：`feat/desktop-pro-redesign`，基线 `b103659`（工作区改动未提交；本轮**未**执行 `git add` / `git commit` / `git push`）
- 生成时间：`e2e-metrics.json` 的 `generatedAt` = **2026-12-01T15:15:39.862Z**（`durationMs=37880`）
- 机器：Windows 11 26200，Node `v24.16.0`，Electron `45.5.0`，playwright-core `1.65.1`
- 轮次：**M4 方案 A 收口轮**（第 3 轮）。前两轮报的 P0 白屏与 B 组冲突确认条缺陷均已在产品侧修复，
  本轮只做「P1 视觉回归 + P2 排版瑕疵 + 清理 + 全量门禁复跑」，不再有 BLOCKED 项。

## 0. 结论（先说结果）

| 门禁 | 命令 | 退出码 | 读数 |
|---|---|---|---|
| 类型 | `npm run typecheck` | **0** | `tsc -p tsconfig.json --noEmit` 无输出 |
| 构建 | `npm run build` | **0** | `build:electron` + `vite build`，`2334 modules transformed`，`built in 511ms` |
| 颜色闸（渲染层） | `scripts/check_colors.py --root desktop/src` | **0** | `OK：…desktop\src 没有硬编码颜色（tokens.css 除外）` |
| 颜色闸（主进程） | `scripts/check_colors.py --root desktop/electron` | **0** | `OK：…desktop\electron 没有硬编码颜色（tokens.css 除外）` |
| M4 单测 | `node e2e/m4/unit-checks.mjs` | **0** | `ok=45 red=0 total=45`，`[m4-unit] VERDICT PASS` |
| M4 真窗 E2E | `node e2e/m4/run.mjs` | **0** | `VERDICT PASS checks=60 failed=0 blocked=0 consoleErrors=0 screenshots=10` |
| M3 回归 E2E | `node e2e/m3/run.mjs` | **0** | `VERDICT PASS checks=80 failed=0 consoleErrors=0 screenshots=20` |
| M3 单测 | `node e2e/m3/unit-checks.mjs` | **0** | `ok=51 red=0` |
| M2 自检 | `npm run test:m2` | **0** | `{"ok":true,…}`（aggregate/heavy/powerSave/sound/pipeline/titleBar/cleanFeed 全项） |
| 后端用例 | `pytest tests/wb/test_fs_probe_drop.py tests/wb/test_importer.py -q` | **0** | `31 passed in 1.46s` |
| 后端静态检查 | `ruff check`（3 文件） | **0** | `All checks passed!` |
| 后端格式检查 | `ruff format --check --diff`（3 文件） | **0** | `3 files already formatted` |
| 真实配置未被动 | E2E 内 `S` 组 4 条 | — | 4/4 `equal=true`（见第 4 节） |

**M4 E2E 断言分组**（`checks=60`）：`0-launch=1 / A=6 / B=5 / C=4 / D=1 / E=1 / F=38 / S=4`。
F 组从 8 条扩到 **38 条**（本轮新增 30 条顶栏布局判据），C 组从 2 条扩到 **4 条**（本轮新增 2 条时间轴头栏判据）。

## 1. 本轮四项任务

### 1.1 任务 1（P1 视觉回归）1100×720 顶栏 7 个阶段 Tab 零省略

**现场**：`m4-F-exhibition-1100x720-workbench.png`（收口前）7 个 Tab 全部省略
（`新建采… | 素材… | 字幕… | 总结… | 切片… | 合并导… | 发…`）。

**根因（可复算的账）**：

- 7 个阶段 Tab 的自然宽度 = `73+61+61+61+61+73+49 = 439`，加 6×2 列间距 = **451px**
  （读数出处：`e2e/m3/run.mjs` 的 F 组 matrix，1100×720 下 `rail scrollWidth/clientWidth = 451/451`）。
- M3（D13.2）让出品牌文字换来约 99px，1100 下实测正好 **451/451 —— 零余量**。
- M4 在右侧动作区加了 `⌘`（命令面板）与 `⌨`（快捷键）两个 22px 图标按钮，连间距 **+52px**。
- 顶栏是 flex：超预算时按 `basis×shrink` 分摊收缩。可收缩的只有阶段轨（`min-width:0; overflow:hidden`）
  与项目胶囊（`min-width:0`），于是阶段轨被压掉 44px ⇒ **7 个标签同时 ellipsis**
  （牙齿读数 `label scrollWidth/clientWidth` 依次少 8/6/6/6/6/8/4px，合计 44px）。

**修法**：只在 `@media (max-width: 1180px)` 内重排窄窗预算，**阶段 Tab 的内边距与字号一个字都不动**
（它既是 M3 的读数基线，也是"零省略"的被测对象；改小它等于把缺陷测成"改小了所以不省略"）。
合计让出约 78px：

| 让位项 | 改动 | 省下 |
|---|---|---|
| 顶栏列间距 + 左内边距 | `gap 8→4`（7 处）、`padding-inline 8→4` | −32 |
| 右侧动作区列间距 | `gap 4→2`（3 处） | −6 |
| 皮肤菜单 | `gap 8→4`、`padding-inline 12→8` | −16 |
| 项目胶囊 / 布局胶囊（共用 `.wb-project__trigger`） | `gap 8→4`、`padding-inline 8→4`、`max-width 240→176`、`.wb-project__title max-width 190→120` | −32 |

**实测读数**（`e2e/m4/run.mjs` F 组，三皮肤 × 双视口六组合**完全一致**）：

```
rail scrollWidth/clientWidth = 451/451        （六个组合）
tab 宽度        = 73/61/61/61/61/73/49
label sw/cw     = 48/48 36/36 36/36 36/36 36/36 48/48 24/24   （零省略）
顶栏高度        = 38   --titlebar-h = 38
1100×720 exhibition 右侧动作区（互不重叠、单行、无裁切）：
  project-capsule  497 → 596    99×26   sw/cw=97/97   「未选择项目」
  command-palette  648.89 → 670.89  22×22  sw/cw=22/22
  keymap           672.89 → 694.89  22×22  sw/cw=22/22
  layout-menu      696.89 → 805.89 109×26  sw/cw=107/107 「单屏标准」
  theme-menu       807.89 → 951    143.11×32 sw/cw=141/141 「Exhibition 展陈」
  window-reserve   955 → 1099      144×36
  ⇒ 项目胶囊与 ⌘ 之间 spacer 实测吸收 44.89px（修前是负余量）
```

**新增判据**（`e2e/m4/run.mjs` F 组，每组合 6 条 × 6 组合 = 36 条，其中 30 条为本轮新增）：

1. `7 个阶段 tab 文字零省略（label scrollWidth<=clientWidth+1）`
2. `阶段轨未被容器裁切（rail scrollWidth<=clientWidth+1）` + 每个 tab 的 `right` 不越过阶段轨右边界
3. `右侧按钮/项目胶囊/主题名两两不重叠`（5 个元素两两矩形求交，容差 0.5px）
4. `右侧按钮/主题名不折行不裁切`（`scrollHeight>clientHeight+1` = 折行；`scrollWidth>clientWidth+1` = 裁切）
5. `顶栏保持单行 38px（--titlebar-h）且控件不出栏`（控件上下边界必须落在顶栏盒内）
6. `Dockview 标签栏背景色同步 --panel-2`（原有）

**牙齿验证（新增判据必须能红）**：把 `@media (max-width: 1180px)` 临时改成 `900px`（= 让 1100 重新吃回原来的超预算），
重跑 `node e2e/m4/run.mjs`：

```
[m4-e2e] VERDICT FAIL checks=60 failed=9 blocked=0 consoleErrors=0 screenshots=10   EXIT=1
[FAIL] F :: studio @1100x720：7 个阶段 tab 文字零省略 :: tabs=["capture:48/40","library:36/30","subtitle:36/30",
        "summary:36/30","clip:36/30","merge:48/40","publish:24/20"]        ← 7 个标签同时被压窄
[FAIL] F :: studio @1100x720：右侧按钮/项目胶囊/主题名两两不重叠 :: layout-menu × theme-menu overlapX=11.66
[FAIL] F :: studio @1100x720：右侧按钮/主题名不折行不裁切 :: wrapped=["theme-menu"]（皮肤名折成两行）
[FAIL] ark @1100x720 同上 3 条；[FAIL] exhibition @1100x720 同上 3 条
```

三条判据族全部变红（零省略 / 不重叠 / 不折行），且红在**正确的位置**（只有 1100×720 的六条，1280×800 全绿）。
注意一个诚实的细节：**顶栏高度那条没有红**（`theme-menu` 是固定 32px 高、内容溢出到盒外），
所以"单行 38px"不能单独兜住折行，必须配第 4 条 `scrollHeight>clientHeight` 才抓得住 —— 这正是一次牙齿跑出来的结论。

改回 `1180px` 后 `workspace.css` 的 sha256 恢复为 `2E6A2D04E15943DC5C6F5DCF6AD6E6CA42070CDEA4B3EBABC38846F569581AED`
（与改前逐字节一致，17313B），重新 `npm run build` 再跑一遍得到第 0 节那份 PASS 读数。

**侧证**：1280×800 的三张 F 截图字节数与上一轮**逐字节相同**
（`96170B / 95440B / 96778B`）—— 说明改动严格被 `max-width:1180px` 圈住，宽窗视觉零变化。

### 1.2 任务 2（P2 排版瑕疵）窄分栏下时间轴头栏文字防折行

**现场**：`m4-C-probe-drop.png` / `m4-A-palette-subtitle.png`（收口前）在 ~440px 内容宽的停靠面板里，
头栏被挤成三段残形：「时间 / 轴」竖排两行、`--:--.--- → --:--.---` 末尾短横折到第二行、
缩放控件标签截成「时间轴放…」。

**根因**：`.wb-timeline__title/.tc/.io` 都是没有 `white-space` 的纯文本 span，
而 **CJK 的最小内容宽度只有 1 个字** ⇒ flex 先把标题压成单字竖排，再让时间码在连字符处断行；
Scrubby 标签带 `overflow:hidden + ellipsis`，顺理成章被截断。

**修法**（`desktop/src/styles/m4.css`）：

- 三个文本节点一律 `white-space: nowrap` + `flex: 0 0 auto`（不再参与挤压，也不再逐字折行）；
- `.wb-timeline__head` 加 `flex-wrap: wrap` + `row-gap: var(--gap-1)`：真的放不下时**整块换行**；
- 缩放 Scrubby `flex: 0 0 auto` + `margin-left: auto`：换到第二行时贴右，不会错位到左边；
- `.wb-timeline__spacer` 补 `min-width: 0`（原来只有 `flex: 1 1 auto`，窄窗下会顶住）。

**实测读数**（C 组新增 2 条判据，切片台面板内容宽 439px，即"窄分栏"现场）：

```
head        439×46   （两行：第一行标题+时间码+吸附图标，第二行缩放控件贴右）
title       "时间轴"        52×18  sw/cw=52/52   white-space=nowrap
tc          "00:00.000"     64.81×18 sw/cw=65/65 white-space=nowrap
io          "--:--.--- → --:--.---" 151.23×18 sw/cw=151/151 white-space=nowrap
zoomLabel   "时间轴放大"    60×18   sw/cw=60/60   （不再截成「时间轴放…」）
```

判据只取两样不随皮肤/字号漂移的量：computed `white-space === "nowrap"`、`scrollWidth <= clientWidth + 1`。

### 1.3 任务 3（P2 清理）临时排错探针与历史故障图

确认无执行入口引用（`grep` 只命中历史报告与被重写的本文件）后删除：

| 路径 | 字节 | 说明 |
|---|---|---|
| `desktop/e2e/m4/probe-conflict.mjs` | 6273 | B 组缺陷最小复现探针（缺陷已修） |
| `desktop/e2e/m4/probe-minimal.mjs` | 6205 | 起窗诊断探针 |
| `desktop/e2e/m4/probe-prefs-db.py` | 1152 | 隔离库只读检查 |
| `docs/screenshots/desktop-pro-m4/m4-0-blocked-empty-root-1280x800.png` | 5810 | 第一轮 P0 白屏证据 |
| `docs/screenshots/desktop-pro-m4/m4-B-blocked-no-confirm-bar-1280x800.png` | 137541 | B 组缺陷证据 |

删除后 `desktop/e2e/m4/` 只剩两个正式入口：`run.mjs`（46754B）、`unit-checks.mjs`（45049B）。

### 1.4 任务 4 全量门禁复跑

见第 0 节表格（12 条命令全部 EXIT=0）。E2E 生成的是**全新截图**：
10 张全部在 `generatedAt=2026-12-01T15:12:07.752Z` 这一轮重写，其中 1100×720 三张字节数
与上一轮不同（`92860 / 92142 / 93530`，修前 `91765 / 92094 / 92429`），1280×800 三张不变。

## 2. M4 E2E 逐组读数（`e2e-metrics.json`）

| 组 | 条数 | 内容 |
|---|---|---|
| `0-launch` | 1 | 渲染端挂载 `[data-testid=wb-workbench]`（`stageTabs=7`、`hasBridge=true`、`pageErrors=[]`） |
| `A` | 6 | Ctrl+Shift+P 呼出 / 模糊搜索 subtitle → 1 条 / 执行切工作区 / 关闭后再开 / Esc 关闭 / activeElement 仍在文档内 |
| `B` | 5 | 三方案切换（PR=Ctrl+K、Resolve=Ctrl+B、剪映=Ctrl+B）/ 冲突确认条（写库前拦截）/ 取消覆盖无残留 / 确认覆盖后对手解绑 / 焦点在 input 时 Space·J·K·L 不触发 |
| `C` | 4 | 真实 `fs.probe_drop` 递归分类 / 不存在路径进 rejected / **时间轴头栏 nowrap 不截断** / **缩放标签完整显示** |
| `D` | 1 | 素材库面板渲染（空态或行数之一为真） |
| `E` | 1 | Scrubby 拖拽 1.00×→1.50× + 双击复原 |
| `F` | 38 | 2 条视口生效 + 6 组合 × 6 条顶栏/皮肤判据 |
| `S` | 4 | 四份真实配置 sha256 前后一致 |

## 3. 跨里程碑 M3 回归（`node e2e/m3/run.mjs`）

```
[m3-e2e] VERDICT PASS checks=80 failed=0 consoleErrors=0 screenshots=20
generatedAt = 2026-12-01T15:12:55.202Z      EXIT=0
```

- 分组：`A=9 B=5 C=7 D=8 H=4 E=2 F=42 S=3`。
- F 组在 1100×720 的四套皮肤（studio/ark/exhibition/system）**全部**保持
  `rail scrollWidth/clientWidth = 451/451`、`tab 两两不重叠`、`document 零横向滚动`
  ⇒ 窄窗让位改动没有把 M3 的基线读数动掉（阶段 Tab 宽度仍是 `73/61/61/61/61/73/49`）。
- **读数时效**：M3 这一轮跑在 `workspace.css` / `m4.css` 两处修复之后；此后唯一的源码级动作是
  §1.1 的牙齿验证（把 `max-width` 临时改 900px 再按字节还原，sha256 `2E6A2D04…` 前后一致），
  `m4.css` 未再改动 ⇒ 产品源码终态与该轮逐字节相同，这组读数对当前树有效。
- 副作用（如实登记）：跑回归会重写 M3 自己的证据面 ——
  `desktop/tests/evidence/M3/e2e-metrics.json` 与 `docs/screenshots/desktop-pro-m3/*.png`（20 张）随之更新。
  这是 E2E 脚本的固有行为，不是本轮改了 M3 的判据。

## 4. 四份真实配置 sha256 前后对比

| 配置 | sha256 | equal |
|---|---|---|
| `~/.bili-scribe/config.yaml` | `619e28cfef528d0091cf1042932bcf201e30e08162cd35de46a22a76b37bc441` | true |
| `~/.bili-scribe/workbench.json` | `0afac4091c905abccbb7b21a161a6d985f2dcc21e176cb8bdebeb8af6428fcb8` | true |
| `~/.video-workbench/config.yaml` | `83a76d0fa01804d991caae157b0a50091aa7ed7659cb113905d14d2161bb8b0e` | true |
| `~/.video-workbench/workbench.json` | `f23cca3dd1ef1370e3061e6ea2afdf16693ef96fc3225da9befea4e012953501` | true |

E2E 全程只写 `%TEMP%\wb-m4-e2e-Dmp1zK\`（本轮隔离目录，含 `config.yaml` 与 `storage`），不触碰真实配置。

## 5. 正式截图清单（`docs/screenshots/desktop-pro-m4/`，共 10 张）

| 文件 | 尺寸 | 字节 | 说明 |
|---|---|---|---|
| `m4-A-palette-subtitle.png` | 1280×800 | 84148 | A 组：命令面板模糊搜索 `subtitle` → 只剩 `stage:subtitle` |
| `m4-B-keymap-conflict.png` | 1280×800 | 141439 | B 组：三方案切换 + 冲突重绑后的表态 |
| `m4-C-probe-drop.png` | 1280×800 | 94936 | C 组：真实 `fs.probe_drop` 界面；**时间轴头栏两行整洁（任务 2 现场）** |
| `m4-E-scrubby.png` | 1280×800 | 95617 | E 组：Scrubby 拖拽后 |
| `m4-F-studio-1280x800-workbench.png` | 1280×800 | 96170 | F 组：studio × 1280×800 |
| `m4-F-ark-1280x800-workbench.png` | 1280×800 | 95440 | F 组：ark × 1280×800 |
| `m4-F-exhibition-1280x800-workbench.png` | 1280×800 | 96778 | F 组：exhibition × 1280×800 |
| `m4-F-studio-1100x720-workbench.png` | 1100×720 | 92860 | F 组：studio × 1100×720；**7 个 Tab 零省略** |
| `m4-F-ark-1100x720-workbench.png` | 1100×720 | 92142 | F 组：ark × 1100×720 |
| `m4-F-exhibition-1100x720-workbench.png` | 1100×720 | 93530 | F 组：exhibition × 1100×720（任务 1 现场） |

历史故障图（白屏、B 组无确认条）已按任务 3 删除，不再列入清单。

## 6. F 组颜色同步读数（六组合全部一致）

| 组合 | Dockview 标签栏 bg | `--panel-2` 期望 | 匹配 |
|---|---|---|---|
| studio @1280×800 | `rgb(38, 38, 41)` | `rgb(38, 38, 41)` | ✓ |
| ark @1280×800 | `rgb(24, 27, 30)` | `rgb(24, 27, 30)` | ✓ |
| exhibition @1280×800 | `rgb(242, 242, 238)` | `rgb(242, 242, 238)` | ✓ |
| studio @1100×720 | `rgb(38, 38, 41)` | `rgb(38, 38, 41)` | ✓ |
| ark @1100×720 | `rgb(24, 27, 30)` | `rgb(24, 27, 30)` | ✓ |
| exhibition @1100×720 | `rgb(242, 242, 238)` | `rgb(242, 242, 238)` | ✓ |

## 7. 证据文件落点

- `desktop/tests/evidence/M4/e2e-metrics.json` —— 60 条断言逐条读数、`readings.matrix[].topbar`（六组合顶栏布局）、
  `readings.timeline`（时间轴头栏）、`readings.keymap/palette/scrubby`、sha256 前后、`blocked[]`（本轮为空）
- `desktop/tests/evidence/M4/unit-checks.json` —— 45 条单测逐条读数 + 未覆盖清单
- `desktop/e2e/m4/run.mjs` / `unit-checks.mjs` —— 场景主体（探针与历史缺陷复现快照已清理）
- 本文件

## 8. 真实未验证边界与剩余风险（如实单列）

1. **项目胶囊"有真实项目"的分支没有判据覆盖。** 本轮 E2E 的项目库为空（截图里是「未选择项目」），
   胶囊实测 99px；窄窗下它 `max-width:176px`、标题 `max-width:120px`。若加载一个带时长/分辨率角标的
   真实项目，胶囊最多再涨约 77px，而 1100×720 下 spacer 只有 44.89px 余量 ⇒ **可能再次压到阶段轨**。
   这条路径没有任何断言（隔离夹具不建项目库），也没有人工读数。
2. **时间轴头栏"换行"这个结果本身没有被钉。** 判据钉的是 `nowrap` + 不截断（机制 + 无裁切），
   没有断言"头栏恰好 46px 两行"。若未来行高或字号变化导致换成三行，判据不会红。
   本轮只做了 439px 一种宽度（切片台面板）的读数，更窄（例如 340px 停靠态）与更宽（单面板全宽）未测。
3. **M4 的 F 组只覆盖三套皮肤（studio/ark/exhibition）**，与任务书一致；`system`（跟随系统）只在 M3 的
   F 组里覆盖（四套皮肤 × 双视口）。M4 的顶栏判据因此没有 `system` 皮肤的读数。
4. **`npm run build` 有两条既有告警**（非失败）：Vite `configLoader: 'native'` 对 `vite.config.ts` 的
   CJS/ESM 提示、`index-*.js` 927.85kB 超过 500kB 的分包建议。两者在本轮之前就存在，本轮未处置。
5. **跨里程碑只回归了 M3/M2**：M0/M1 的 `e2e/m0`、`e2e/m1` 与 `npm run smoke` 本轮未跑（任务书未列）。
   `npm run smoke` 只验 `#/showcase` 路由这一条缺口仍然存在（沿用上一轮建议）。
6. **`check_colors.py` 只扫 `.css/.ts/.tsx` 的颜色字面量**：本轮新增的顶栏让位全部走 `var(--gap-*)` /
   `var(--titlebar-h)` 与整数 px，没有新增色值；"不折行/不重叠"这类几何契约不在它的扫描面内，
   由第 1.1 节那 30 条 E2E 判据兜。
