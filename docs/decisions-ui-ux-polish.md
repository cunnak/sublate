# 决策记录：VideoWorkbench 全站 UI/UX 翻新（2026-11-30）

> 经 `ui-ux-pro-max` 体检与 `grill` 三轮对齐拍板，本文件记录本次 UI/UX 翻新的全部范围、视觉规范、交互取舍与切片验收节奏。后续切片施工前必先核对本文件。

## 1. 范围与协作节奏

- **改造范围（Q1=C）**：按 **P0 → P1 → P2 → P3** 四个独立切片依次推进全站翻新。
- **隔离开发（Q4=B / Q9）**：在独立 `git worktree`（`C:\Users\b1596\Desktop\videoworkbench（dsh）\wt-ui-ux-polish`，分支 `feat/ui-ux-polish`，基线 `d062a9e`）施工，不触碰主工作区 `repo/` 内既有在途的 4 个 pipeline 文件（`app.css` / `app.js` / `mock.js` / `newtask.js`）。
- **交付门禁**：每完成一个切片，必须通过 `scripts/check_colors.py`、`pytest` 回归、Playwright 双皮肤（`ark` + `exhibition`）双视口（1280×800 + 1100×720）真浏览器验证与截图自查，经用户确认后再 `git commit`。

## 2. 视觉与色板规范（Q2=B / Q5=C 方案 2）

- **美学路线**：**暗影酸绿升级 + 博物馆纯纸（Refined Ark / Crisp Paper）**。延续 VideoWorkbench / BiliScribe 原有的工业酸绿与纸感展陈辨识度，解决表面层级偏平、浅色偏灰黄以及 `--dim` 不达 WCAG AA（4.5:1）的问题。
- **兼容键名**：HTML/配置/RPC 继续沿用 `data-skin="ark" | "exhibition"` 内部键名与 `tokens.css` 单一真源（`check_colors.py` 零硬编码守卫不放宽）。
- **方案 2 基准色板（实测全项对比度 ≥ 4.5:1 WCAG AA）**：

| Token | `ark`（深色） | `exhibition`（浅色） | 用途说明 |
|---|---|---|---|
| `--bg` | `#090A0B` | `#F7F7F5` | 应用主背景 |
| `--panel` | `#111315` | `#FFFFFF` | 卡片 / 顶栏 / 侧栏 |
| `--panel-2` | `#181B1E` | `#F2F2EE` | 次级表面 / 输入框 / 表格头悬停 |
| `--text` | `#F2F4F3` | `#141716` | 主文本 |
| `--text-2` | `#C5CDC9` | `#333A37` | 次主文本 |
| `--muted` | `#929B97` | `#56605C` | 次级说明文本 |
| `--dim` | `#818C87` | `#626C68` | 弱化文本 / 表头 / 占位提示 |
| `--acid` | `#CFE83E` | `#B8CC1E` | 主强调按钮填充 |
| `--acid-tx` | `#CFE83E` | `#485E00` | 文本高亮 / 激活边线 / 链接悬停 |
| `--on-acid` | `#090A08` | `#0A0C06` | 主强调按钮内文字 |
| `--ember` | `#FF7A45` | `#C4186F` | 警示 / 缺失状态 |
| `--danger` | `#FF7070` | `#B42318` | 危险操作 |

## 3. 密度、字号与图标规范（Q6=B + Phosphor 内联 SVG）

- **信息密度**：**均衡阅读态**。素材库、切片台、任务中心保持紧凑利落（1100×720 最小窗零横向溢出、三栏独立滚动）；字幕校对与总结阅读区保持舒适行距与留白。
- **字号体系**：严格收口至 `DESIGN.md` 要求的 **最多 4 档字号，全站最小 12px**（消除 9px–11.5px 的过小字号声明）。
- **图标体系**：因桌面端 `file://` 加载且 CSP 严格禁止外连（`connect-src 'none'`），采用 **Phosphor 风格统一 1.5px 线宽矢量 SVG 内联进 `ui.js` `ICONS` 表**，替换原有粗糙手绘图标，并补齐「轻量总结 / 任务中心 / 打开目录 / 深浅色 / 总结 / 切片」等图标，消除「轻量总结」与「字幕」的图标撞车。

## 4. 中文化边界（Q3=A）

- **UI 全面中文化**：顶栏皮肤切换按钮与设置页选项改为纯中文（「深色 / 浅色」），底层 `data-skin="ark"|"exhibition"` 与 `ui.skin` 配置键值不变。
- **业务枚举全覆盖**：
  - `wb_asset.kind`（实库实测全集：`source` / `thumb` / `audio` / `subtitle` / `summary` / `export`，及扩展 `transcript`）已在 `d062a9e` 中通过 `ui.assetKindText` 统一中文化。
  - `wb_project.source_kind`（实库实测全集：`bilibili` / `local` / `bili_light`）统一中文化（`B站` / `本地导入` / `轻量总结`）。
  - 详情页时间格式去除 ISO `T`（统一为 `YYYY-MM-DD HH:MM`）。

## 5. 交互与表单收口（Q7）

- **素材库三栏与资产表**：
  - 左侧主导航 `--rail-w` 由 `220px` 收窄至 `156px`，为全站多栏工作区释放 64px 横向空间（4 字导航项不截断）。
  - 锁定 `.page--library` 视口高度，实现左栏（内部树可滚+底部按钮固定）、中栏列表、右栏详情三栏各自独立纵向滚动。
  - 资产表按语义分配列宽（类型 / 文件自适应主宽 / 大小右对齐 / 状态），取消 hover 换行抖动；点击在位资产文件名调用 `fs.reveal` 在系统文件管理器中定位该文件。
  - 详情卡动作区分主次，并为已转录/已总结项目补齐直达「总结」「切片台」的快捷入口。
- **设置页表单统一**：将 `settings.js` 表单彻底迁移至 `DESIGN.md` 规定的 `styles__card` 结构，并同步更新 `tests/wb/` 下对应 UI 回归测试。

## 6. 四切片执行清单

1. **切片 1（P0｜结构与布局修复）**：左栏「设置」去重、素材库三栏独立滚动、资产表列宽重分配与 `fs.reveal` 定位文件。
2. **切片 2（P1｜设计系统与无障碍收口）**：`tokens.css` 落地「方案 2」双皮肤色板、`ui.js` 接入内联 Phosphor SVG 图标、全站字号收口（4 档 / ≥12px）、统一 `:focus-visible` 焦点环与 `prefers-reduced-motion`。
3. **切片 3（P2｜彻底中文化与操作提效）**：皮肤名/来源类型/时间格式去 `T` 彻底中文化、素材库详情卡主次分级与「总结 / 切片台」直达、顶栏任务中心按钮辨识度提升。
4. **切片 4（P3｜跨页收口与测试同步）**：`settings.js` 迁入 `styles__card`、`subtitles.js`/`summary.js` 三态收口、同步更新 `tests/wb/` 中对应 UI 断言并跑全量离线回归。

## 7. 风险备忘

- 主工作区 `repo/` 上另有 4 个未提交的 pipeline 前端改动（尤其 `app.css` 与 `app.js`），后续把 `feat/ui-ux-polish` 合回 `main` 时需注意与该分支按区块解冲突。
