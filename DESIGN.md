# DESIGN.md —— video_workbench 界面规范

本文件是界面的长期约束，不是一次性说明。任何 UI 改动先对照本文件；用户纠正过的审美问题追加到「变更记录」，同一条不用用户说第二遍。

## 1. 基本盘

- 界面底色只用 `tokens.css` 的语义变量。禁止在页面 CSS 里出现 `#RRGGBB`、`rgb()`、`rgba()`。
- 双皮肤必须同时成立：`ark`（深色）与 `exhibition`（浅色）。改一处颜色，两个皮肤都要看。
- 字号最多四种，最小 12px；层级靠字重、颜色和间距拉开，不靠字号堆叠。
- 圆角嵌套：里层圆角 = 外层圆角 − 内边距。容器 8px 时，卡片用 6px（`--radius-sm`）。

## 2. 设置卡片（统一规范）

设置卡片是本项目表单的唯一基本单元，适用于字幕样式、设置页及同类面板。

### 2.1 结构

```html
<label class="styles__card">
  <span class="styles__card-text">
    <span class="styles__card-title">标题</span>
    <span class="styles__card-hint">可选的一行说明</span>
  </span>
  <span class="styles__card-control"><!-- 控件 --></span>
</label>
```

- 单行左右排布：`display:flex; align-items:center; justify-content:space-between; gap:var(--gap-3);`
- 左侧标题 13px `var(--text)`；说明 12px `var(--muted)`，只允许一行。
- 右侧控件不收缩：`flex-shrink:0`。
- 卡片底色 `var(--panel-2)`，边框 `1px solid var(--line)`，圆角 `var(--radius-sm)`。
- 放平：无发光、无毛玻璃、无渐变、无投影。

### 2.2 控件宽度

| 控件 | 形式 | 宽度 |
|---|---|---|
| 下拉 | `select.select` | 148px |
| 数字 | `input.input.styles__num[type=number]` | 96px，保留步进箭头与 min/max/step |
| 颜色 | `input.styles__color[type=color]` | 色块约 56×28px，边框 `1px solid var(--line)`，圆角 `var(--radius-sm)` |
| 不透明度 | `div.styles__range-wrap` | 约 148px，range + 右侧百分比 `span.styles__hint` |
| 开关 | `input[type=checkbox]` | 原生尺寸 |

### 2.3 文案

- 标题直接说字段名，不写「设置主字幕的大小」这类复述。
- 说明只在能提供额外信息时出现：单位、0 值含义、导出近似行为、生效前提。
- 同一个意思只说一遍；标题说过的，说明里不再说。

### 2.4 图标与装饰

- 卡片左侧不放图标；不新增手绘 SVG。
- 正文和按钮里的 emoji 换成图标库图标或删掉。当前项目未引入图标库，默认删掉。
- 不为「好看」加小药丸、小眉标、彩色竖条；分组先靠空白，空白不够用底色，最后才用分割线。

## 3. 页面骨架

- 应用左侧导航固定 `--rail-w`；页面内边距 `--page-pad`。
- 双栏页面（如字幕样式）在 1100px 最小窗口下仍是双栏，禁止改成上下堆叠。
- 左栏独立纵向滚动，右栏独立纵向滚动；整页零横向滚动条。
- 右栏的预览和预设卡在常规高度下一屏可见，不随左栏滚动移出视口。

## 4. 交差前检查（de-slop 清单）

1. 删除测试：每一行说明、标签、装饰，删掉会不会少信息？不会就删。
2. 渐变和发光：黑白灰为底，颜色留给内容和最重要的按钮；无要求不用渐变/毛玻璃/霓虹边。
3. 图标：正文和按钮里的 emoji 删掉或换统一图标库。
4. 卡片：一层就够；左边没有状态要表达时，不加彩色竖条。
5. 字号：全页最多四种，最小 12px。
6. 圆角：里层 = 外层 − 内边距。
7. 文案：按钮写动作，标题直接说内容，同一件事只说一遍。
8. 动画：天天点的操作即时响应；装饰性回弹、晃动、漂浮改成干脆切换。

## 5. 变更记录

- 2026-11-20：建立本文件；确定设置卡片统一规范（无图标、无复述说明、单行左右排布、纯 token 着色、双皮肤）、双栏最小宽度规则与 de-slop 检查清单。原因：字幕样式页右栏需要一套可复用的卡片语言，避免每个面板各写一套。
- 2026-11-30：启动全站 UI/UX 翻新（决策档见 [docs/decisions-ui-ux-polish.md](docs/decisions-ui-ux-polish.md)）：确定采用「方案 2（Refined Ark / Crisp Paper）」双皮肤色板以补齐 `--dim` WCAG AA（4.5:1）对比度与表面层次；图标统一采用 1.5px 线宽 Phosphor 风格 SVG 内联至 `ui.js`（零外链满足离线 CSP）；重申全站字号收口至 4 档且最小 12px；设置页表单将统一迁入 `styles__card`。
- 2026-11-30：`--rail-w` 由 `220px` 收窄至 `156px`。原因：原 220px 左侧导航右侧留白过大，挤压 1100–1280px 下多栏工作区；4 字导航项在 156px 下仍有充足余量，全站每页多释放 64px 横向空间。
