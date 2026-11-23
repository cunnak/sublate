# 字幕样式页界面重塑 · 执行计划书（交 DeepSeek 执行）

> 版本：v1.0（2026-11-23）
> 执行者：DeepSeek（无前序对话上下文亦可直接按本文逐阶段执行）
> 权威决策依据：`docs/decisions-subtitle-style-ui.md`（U1–U13，已逐项确认）与 `docs/decisions-subtitle-style.md`（Q3、Q5–Q23 继续有效；Q4 界面部分已被 U1–U13 取代）
> 仓库作业规则：`AGENTS.md`（开工前必读第一、三、三点五、四、六节）

---

## 一、目标、架构与改动边界

### 1.1 目标
把 VideoWorkbench 字幕样式页（全局默认与单视频项目覆盖共用同一页面组件 `video_workbench/web/js/pages/styles.js`）重塑为类 VideoCaptioner 的**双栏工作台**：
- **左栏（固定宽，可独立纵向滚动）**：分组设置卡片列表，首屏清爽只露核心 6 项，其余完整 ASS / 圆角参数收进各组末「高级设置」折叠区。
- **右栏（自适应宽，不随左栏滚动出视口）**：自上而下依次为「作用域与保存状态卡」→「大尺寸画布预览 + 精确预览按钮 + 渲染结果位」→「预设管理三张卡（选择样式 + 更多菜单 / 新建样式 / 打开样式文件夹）」。
- 视觉层**沿用 WB 现有 CSS tokens 与双皮肤（`ark` / `exhibition`）**，按 `de-slop` 清单做减法（不配图标、删复述型小字、卡片放平、严禁硬编码颜色）。

### 1.2 改动必要性与范围围栏（Scope Fence）
既有表单把每面 23 个字段平铺成网格、预览压在表单下方，导致首屏信息过载且调参数时看不见预览；仅改 CSS 无法重排 DOM 结构与折叠/菜单交互，因此必须改动前端 4 个文件并同步对应测试与截图脚本。

**允许改动清单**：
| 文件 | 动作 | 职责 |
|---|---|---|
| `DESIGN.md`（仓库根） | 新建 | 记录 WB 设置卡片与字幕样式页界面规范（首条规范） |
| `video_workbench/web/js/components/subtitle_style_form.js` | 重构 | 统一设置卡片、分组结构、高级折叠区、模式条件显隐、预览设置组 |
| `video_workbench/web/js/components/subtitle_style_preview.js` | 调整 | 移出三个预览下拉框（改由左栏承载），仅渲染画布、提示行、精确预览按钮与结果位 |
| `video_workbench/web/js/pages/styles.js` | 重构 | 新双栏布局、作用域/状态卡、预设三卡与「更多」菜单、局部刷新防丢焦点 |
| `video_workbench/web/css/styles.css` | 重写 | 纯 token 双栏布局、设置卡片、色块、折叠区、弹出菜单、窄窗（≤1180px）保两栏 |
| `tests/wb/frontend_test.js` | 同步 | 适配预设下拉与「更多」菜单选择器，保留全部作用域/自动保存/防呆断言 |
| `tests/wb/test_style_preset_rename_ui.py` | 同步 | 适配预设下拉与「更多 → 重命名」路径；退役已移除输入框的旧用例并替换为 U10 新建自动选中用例 |
| `scripts/shoot_wb.py` | 同步 | 更新样式页截图脚本，覆盖 1440/1100 × 全局/项目 + 圆角条展开态 |
| `video_workbench/__init__.py` | 阶段 4 抬版本 | `0.3.5` → `0.3.6`（仅在用户验收全部通过后） |

**严禁改动清单（硬红线）**：
- `video_workbench/core/styles.py`、`video_workbench/core/subtitles.py`、`video_workbench/app/service.py`、`video_workbench/infra/*`（后端数据模型、校验、RPC 协议、ASS 渲染逻辑一字不动）。
- `video_workbench/web/css/tokens.css`（不新增颜色变量，只用现有语义 token）。
- `video_workbench/web/js/components/ui.js`（不手画新 SVG 图标；不改动公共弹窗组件）。
- `video_workbench/web/js/pages/settings.js`、`video_workbench/web/js/pages/subtitles.js`（两处路由调用 `WB.router.go("styles", ...)` 保持不变）。
- `bili_scribe/` 与全部字节锁定路径（`resources/prompts/*.txt` 等）。

### 1.3 兼容性边界与必须保留的定位属性
以下属性与契约被现有测试/运行路径直接依赖，**禁止改名或删除**：
- 表单定位属性：`data-face`（`primary` / `secondary`）、`data-field`（所有既有字段名）、主/副字号输入框的 `aria-label="字号"` 与 `.styles__num` 类名。
- 容器与状态 ID：`#styles-edit`、`#styles-preview`、`#styles-canvas-host`、`#styles-render`、`#styles-list`、`#styles-scope-pill`（带 `data-scope="global|inherited|project"`）、`#styles-state`、`#styles-error`、`#styles-errors`。
- 按钮与预设定位：`#styles-save-as`、`#styles-rename`、`#styles-duplicate`、`#styles-delete`、`data-preset-id`（移至 `<select id="styles-preset-select">` 的每个 `<option data-preset-id="...">`）。
- 顶层双栏容器类名：`.styles__grid2`；精确预览图类名：`.styles__render-img`。
- `tests/wb/test_web_tristate.py` 静态扫描契约：
  1. `pages/styles.js` 必须保留 `"正在读取样式列表"` 的加载态提示（`state.listLoading` 分支）。
  2. `pages/styles.js` 必须保留 `function importJson(` 并通过 `WB.rpc("fs.pick", ...)` 选文件。
- 离页钩子名必须保持 `destroy`（`WB.router.define("styles", { ..., destroy: destroy })`），离页时 `flush()` 把在途改动落盘。

### 1.4 TDD Route
- `mode`: `auto` → `decision`: `light`
- 理由：纯前端视图与交互重构，不改动后端持久化/schema/渲染契约；由既有真后端 Playwright 套件（`test_styles_real_backend_ui.py`、`test_style_preset_rename_ui.py`）、jsdom 前端契约测试（`frontend_test.js`）、静态门禁（`check_colors.py`、`test_web_tristate.py`、`ruff`）以及真浏览器多尺寸截图联合验证。

---

## 二、界面与交互详细规格

### 2.1 双栏布局与视口宽度预算（U1、U8）
- `tokens.css` 已定义左侧应用导航 `--rail-w: 220px`、`--page-pad: 24px`。
- 默认桌面宽（如 1440px，内容区宽 1172px）：
  - `.styles__grid2`：`grid-template-columns: 380px minmax(0, 1fr); gap: var(--gap-4);`
  - 左栏 380px，右栏 776px。
- 窄窗口 `@media (max-width: 1180px)`（覆盖最小窗口 1100×720，内容区宽 832px）：
  - **禁止改为上下堆叠**。
  - 左栏收至 `340px`（`grid-template-columns: 340px minmax(0, 1fr)`），右栏约 `476px`，预览画布按 `max-width: 100%` 等比缩小，**整页零横向滚动条**。
- 滚动分工：
  - `.styles` 撑满视口高度（`height: 100%; min-height: 0;`）。
  - 左栏 `#styles-edit` 独立纵向滚动（`overflow-y: auto; min-height: 0;`）。
  - 右栏独立纵向滚动（`overflow-y: auto; min-height: 0;`），常规高度下作用域卡 + 画布预览 + 预设三卡一屏可见，不随左栏滚动移出视口。

### 2.2 设置卡片统一规范（U1、U9、U11，同时写入 `DESIGN.md`）
- **无图标**：卡片左侧不放任何图标，不新增手绘 SVG。
- **无复述型说明**：只在说明能提供额外信息（单位、0 值含义、导出近似行为、生效前提）时显示一行 12px `var(--muted)`；严禁出现「设置主字幕的大小」这类复述标题的文案。
- **卡片结构**：单行左右排布（`display: flex; align-items: center; justify-content: space-between; gap: var(--gap-3);`）：
  - 左：标题（13px `var(--text)`）+ 可选单行说明（12px `var(--muted)`）。
  - 右：控件区（不收缩 `flex-shrink: 0`）：
    - 下拉：`select.select`（宽 148px）
    - 数字：`input.input.styles__num[type="number"]`（宽 96px，保留步进箭头与 `min`/`max`/`step`）
    - 颜色：`input.styles__color[type="color"]`（色块约 56×28px，边框 `1px solid var(--line)`，圆角 `var(--radius-sm)`，点击呼出系统取色器）
    - 不透明度：`div.styles__range-wrap`（宽约 148px，含 `input.styles__range[type="range"]` + 右侧百分比文本 `span.styles__hint`）
    - 开关：`input[type="checkbox"]`
- **视觉约束（`de-slop` + `tokens.css`）**：
  - 卡片底色 `var(--panel-2)`，边框 `1px solid var(--line)`，圆角 `var(--radius-sm)`（6px，配合外容器 8px 满足嵌套圆角规则）；放平，无发光/毛玻璃/无故渐变。
  - 组标题 14px 加粗 `var(--text)`；全页不超过 4 种字号，最小 12px。
  - **零硬编码颜色**：`styles.css` 中严禁出现任何 `#RRGGBB` / `rgb()` / `rgba()`，全部使用 `tokens.css` 语义变量，确保 `ark`（深色）与 `exhibition`（浅色）两套皮肤均清晰可读。

### 2.3 左栏 `#styles-edit` 分组与字段清单（U2、U5、U6、U11、U13）

> 实测依据：`video_workbench/core/subtitles.py` 的 `ass_style_records` 在 `mode == "rounded"` 时直接 `return [_rounded_record(conf, factor=factor)]`，不读取 `layout`、`vertical_gap`、`primary.*`、`secondary.*`。为避免「假支持」，`rounded` 模式下隐藏这些不生效的控件；切换模式时只改可见性，不清空后端两套字段。

#### 组 1：`字幕排布`
1. **渲染模式**（`data-field="mode"`，`select`：`普通字幕（描边）` / `圆角背景条`）
   - 切换模式时触发左栏表单重绘（展开/切换对应分组），并走 `scheduleSave()`。
2. *(仅 `mode === "ass"` 显示)* **字幕排布**（`data-field="layout"`，`select`：`原文在上` / `译文在上` / `仅原文` / `仅译文`）
3. *(仅 `mode === "ass"` 显示)* **垂直间距**（`data-field="vertical_gap"`，`number`，0–1000 step 1；说明：`主副两行之间的距离（px）`）

#### 组 2A（仅 `mode === "rounded"` 显示）：`圆角背景`
- **首屏 6 张卡**（全部绑定 `draft.rounded.*`，带 `data-field`）：
  1. 字体（`font`，`select`，含系统字体列表并保留已卸载当前字体）
  2. 字号（`size`，`number`，12–120 step 1）
  3. 文字颜色（`text_color`，`color` 色块）
  4. 背景颜色（`bg_color`，`color` 色块）
  5. 背景不透明度（`bg_alpha`，`range` 0–1 step 0.05 + 百分比）
  6. 圆角半径（`corner_radius`，`number`，0–40 step 1；说明：`预览生效；导出 ASS 按方框近似`）
- **折叠区** `<details class="styles__advanced" data-advanced="rounded">`（默认收起，summary 文案 `高级设置`），内部全用设置卡片：
  - 左右内边距（`padding_h`，0–200 step 1）
  - 上下内边距（`padding_v`，0–100 step 1）
  - 底边距（`margin_bottom`，0–400 step 1）
  - 行距（`line_spacing`，0–40 step 1）
  - 字间距（`letter_spacing`，-20–20 step 0.1）
  - 主字幕带背景（`primary_box`，checkbox）
  - 副字幕带背景（`secondary_box`，checkbox）

#### 组 2B & 2C（仅 `mode === "ass"` 显示）：`主字幕样式`（`primary`）与 `副字幕样式`（`secondary`）
两面结构完全对称，控件均带 `data-face="primary|secondary"` 与 `data-field`：
- **首屏 6 张卡**（照 VideoCaptioner 顺序）：
  1. 主/副字幕字体（`font`，`select`）
  2. 主/副字幕字号（`size`，`number`，12–120 step 1；**`aria-label` 保持 `"字号"`**，供 `frontend_test.js` 匹配）
  3. 主/副字幕间距（`spacing`，`number`，-20–20 step 0.1；说明：`字间距（px）`）
  4. 主/副字幕颜色（`color`，`color` 色块）
  5. 主/副字幕边框颜色（`outline_color`，`color` 色块）
  6. 主/副字幕边框大小（`outline_width`，`number`，0–100 step 0.5；说明：`0 为无描边`）
- **折叠区** `<details class="styles__advanced" data-advanced="primary|secondary">`（默认收起，summary 文案 `高级设置`），内部按 5 个主题小组分组，每项均为设置卡片：
  - **文字效果**：加粗（`bold`）、斜体（`italic`）、下划线（`underline`）、删除线（`strikeout`）、文字不透明度（`opacity`）、描边不透明度（`outline_opacity`）、模糊（`blur`，0–100 step 0.1）
  - **阴影**：阴影距离（`shadow_distance`，0–100 step 0.5；说明：`0 为无阴影`）、阴影颜色（`shadow_color`）、阴影不透明度（`shadow_opacity`）
  - **背景**：边框样式（`border_style`，`描边 + 阴影` / `实心框`）、背景颜色（`background_color`；说明：`实心框样式下生效`）、背景不透明度（`background_opacity`）
  - **位置与对齐**：对齐方式（`alignment`，1–9 九宫格）、左边距（`margin_l`，0–1000）、右边距（`margin_r`，0–1000）、底边距（`margin_v`，0–1000）
  - **变形**：横向缩放 %（`scale_x`，10–1000）、纵向缩放 %（`scale_y`，10–1000）、旋转角（`angle`，-360–360 step 0.5；说明：`单位：度`）

#### 组 3（始终位于左栏最末）：`预览设置`（U5）
全部绑定 `draft.preview.*`，改动立即刷新快速画布并触发 `scheduleSave()`：
1. **预览文字**（`data-field="preview.text_length"`，`select`：`短句` / `中句` / `长句`）
2. **预览方向**（`data-field="preview.orientation"`，`select`：`16:9 横屏` / `9:16 竖屏`）
3. **预览背景**（`data-field="preview.background"`，`select`：`深色` / `浅色` / `图片`）

> 表单内**删除**原「名称」输入框（U7）。

### 2.4 右栏结构（U3、U5、U7、U10）

自上而下 3 块：

1. **顶部：作用域与保存状态卡**（U7）
   - 左侧：
     - `span#styles-scope-pill.pill.styles__scope-pill[data-scope="global|inherited|project"]`（文案：`全局默认` / `正在继承全局` / `项目覆盖`；继承态用 `var(--ember)`、项目覆盖态用 `var(--accent)`）
     - 一行简短说明（全局页：`未单独覆盖的视频会跟随此配置`；项目继承态：`改动任意项后将建立独立覆盖`；项目覆盖态：`已独立覆盖，全局改动不影响此视频`）
     - 状态文本 `span#styles-state.styles__hint`（显示：`改动会自动保存` / `有改动未保存` / `保存中…` / `已保存` / 预设操作反馈）
   - 右侧：
     - 项目页：`恢复继承全局` 按钮（`state.inherited` 时 `disabled`）
     - 全局页：`恢复内置默认` 按钮
   - **不放「保存」按钮**（U7）；自动保存（400ms 防抖）与离页 `destroy() -> flush()` 保持不变。
   - 紧贴卡片下方：错误提示区 `#styles-error` 与 `#styles-errors`（校验失败或保存出错时展示，正常隐藏）。

2. **中部：预览区 `#styles-preview`**（U5）
   - 仅保留画布容器 `#styles-canvas-host`（大尺寸居中展示，横屏与竖屏均按比例适配右栏宽度，最大高度合理约束避免把预设三卡挤出视野）。
   - 画布正下方一行操作栏：
     - 左：`画布为近似排版，字体度量与半透明叠加请以精确预览为准`（单行 12px `var(--muted)`）
     - 右：`精确预览` 按钮（`id="styles-exact-preview"`，文案保持 `"精确预览"`）
   - 操作栏下方：`#styles-render`（精确预览图 `.styles__render-img` 与缺字体/状态说明）。

3. **底部：预设管理三张卡 `#styles-list`**（U3、U10）
   - 加载态保留 `ui.loading("正在读取样式列表…")`，错误态保留 `ui.errorBlock(...)`（守 `test_web_tristate.py` 契约）。
   - 正常态渲染三张设置卡片：
     - **卡 1：选择样式**
       - 说明：`选中后复制到当前配置，不反写预设`
       - 右侧控件组：
         - 下拉框 `select#styles-preset-select.select`：
           - 列出 `state.list` 全部预设，每项 `<option value="<id>" data-preset-id="<id>">名称（内置预设可加 "（内置）" 后缀或纯名，注意与测试断言一致）</option>`。
           - 若当前 `draft.base_preset_id` 或 `draft.id` 命中列表项则选中该项；否则放一个首项占位 `<option value="">未选择预设（自定义）</option>`（禁止选中空项触发 `pickPreset`）。
           - `change` 事件调用 `pickPreset(select.value)`。
         - 「更多」触发按钮 `button#styles-more-btn.btn.btn--ghost`（文案 `更多`）+ 紧随其后的弹出菜单 `div#styles-more-menu.styles__menu`（默认 `hidden`，点击 `#styles-more-btn` 切换显隐；点击菜单项、点击菜单外区域或按 `Escape` 时自动关闭；需在 `destroy()` 中清理挂载到 `document` 的监听器避免内存泄漏）：
           - `button#styles-rename`：`重命名`
           - `button#styles-duplicate`：`复制`
           - `button#styles-delete`：`删除`（danger 样式；当前无已保存预设或命中内置预设时 `disabled`）
           - 分隔线
           - `button#styles-import`：`导入 JSON`
           - `button#styles-export`：`导出 JSON`
     - **卡 2：新建样式**
       - 说明：`基于当前配置另存为新预设`
       - 右侧按钮：`button#styles-save-as.btn.btn--ghost`（文案 `新建样式`，点击调用 `saveAsPreset()`）。
     - **卡 3：打开样式文件夹**
       - 说明：`在文件管理器中打开样式目录`
       - 右侧按钮：`button#styles-reveal.btn.btn--ghost`（文案 `打开样式文件夹`，点击调用 `revealStyles()`）。

### 2.5 关键工程细节与防踩坑（必读）

1. **禁止自动保存打断输入焦点与收起高级区**：
   - 旧版 `pages/styles.js` 在 `flush()` 成功后调用了整页重绘 `paintAll()`，这会导致用户展开「高级设置」输入后 400ms 突然丢失焦点并把 `<details>` 合上。
   - **要求**：
     - 在 `subtitle_style_form.js` 中记住各高级区展开状态（如 `expanded = { primary: false, secondary: false, rounded: false }`，在 `<details>` 的 `toggle` 事件里同步）。
     - `flush()` 成功后**只更新**状态文本（`paintBar()`）、作用域卡（`paintScope()`）与错误区（`paintErrors()`），**不重绘 `#styles-edit` 与 `#styles-preview`**。
     - 仅在 `loadEffective`、`pickPreset`、`resetScope`、`resetGlobal` 或用户切换 `mode`（`ass` ↔ `rounded`）时重建表单。
2. **「新建样式」（`saveAsPreset`）自动选中新预设，但不污染项目继承态（U10）**：
   - `style.save` 成功后，执行 `loadList()`，并在内存中把 `state.draft.id = data.style.id`、`state.draft.base_preset_id = data.style.id`、`state.draft.name = data.style.name`，然后重绘 `#styles-list`（使 `#styles-preset-select` 自动选中新预设，且「更多 → 重命名/删除/导出 JSON」立即可用于该预设）。
   - **切勿**在 `saveAsPreset()` 成功后额外触发 `style.effective.put`：若用户当时在项目页且处于「正在继承全局」，仅保存一个预设模板**不应**顺手创建项目覆盖。
3. **预设删除与重命名后的一致性**：
   - `removePreset()` 删掉当前选中的预设后，除清 `state.draft.id = ""` 外，也清 `state.draft.base_preset_id = ""`（若等于被删 id），再 `loadList()` 重绘下拉框，避免下拉框悬空指着已删预设。
   - `renamePreset()` 成功后同步更新 `state.draft.name = data.style.name`，再 `loadList()` 重绘下拉框。
4. **`AGENTS.md` 硬纪律**：
   - Python 一律用 `.venv/Scripts/python.exe`；中文输出先设 `PYTHONIOENCODING=utf-8`。
   - 跑 `pytest tests/wb` 前把 Git for Windows 放 PATH 最前（`$env:PATH="C:\Program Files\Git\cmd;$env:PATH"`），否则 `test_git_no_normalization_on_locked_paths.py` 会因 niugit 报红。
   - 改大文件禁止「read 全文 + write 整写」，只用局部替换；每笔改动后看 `git diff --numstat`。
   - `git commit` 必须 `-m "消息"` 在前、`-- <paths>` 在后（带显式 pathspec），提交后跑 `git log --oneline -1` 核验。
   - 汇报 `ruff` 结果必须附「命令原文 + 范围 + 剩余条数」三个数。

---

## 三、分阶段执行步骤与确认闸门

> 严格执行阶段式推进：**每个阶段完成并自测通过后，暂停向用户汇报改动与证据，等待用户确认后再执行该阶段的 Git commit**。未存档前严禁开启下一阶段大改。

### 阶段 0：开工基线核查（只读，不改文件）
1. 确认工作区状态与基线 commit：
   ```powershell
   git status --porcelain
   git log --oneline -3
   ```
   （若已有未存档的无关改动，先汇报用户并停止。）
2. 复核 `docs/decisions-subtitle-style-ui.md`、`docs/decisions-subtitle-style.md`、`AGENTS.md`。
3. 跑两项轻量基线读数：
   ```powershell
   .venv/Scripts/python.exe scripts/check_colors.py
   npm run test:wb
   ```
4. 汇报基线结果，确认无阻塞后进入阶段 1（本阶段只读，无 commit）。

---

### 阶段 1：建立 `DESIGN.md` + 重构表单组件（`subtitle_style_form.js`）
- **改动文件**：
  1. 新建仓库根 `DESIGN.md`：记录 WB 设置卡片规范（卡片结构、无图标、禁复述型说明、纯 token、双皮肤、`de-slop` 减法与嵌套圆角原则）。
  2. 重构 `video_workbench/web/js/components/subtitle_style_form.js`：
     - 抽出统一的 `settingCard(title, hint, control)` 工厂，覆盖 select / number / color / range+percent / checkbox 五类控件。
     - 按 §2.3 实现 4 个逻辑分组：`字幕排布`、`圆角背景`（条件显示）、`主字幕样式` & `副字幕样式`（条件显示）、`预览设置`。
     - 保留全部 `data-face`、`data-field`、`aria-label="字号"`、`.styles__num`；颜色控件使用 `.styles__color`；移除「名称」输入框。
     - 接入 `onModeChange` 回调（供页面在 `ass` ↔ `rounded` 切换时仅重绘左栏表单，不丢失折叠状态）。
     - 维护 `<details class="styles__advanced">` 的展开状态记忆 map。
- **阶段自检**：
  - `node -c video_workbench/web/js/components/subtitle_style_form.js` 零语法错。
  - 对照 `video_workbench/core/styles.py` 逐一核对 `FACE_*`、`ROUNDED_*`、`preview.*` 字段：确保所有字段均有对应控件且没有遗漏（没有暗中丢字段）。
- **闸门**：向用户展示 `DESIGN.md` 内容摘要、字段映射核对表与 `git diff --numstat`，**等用户确认后 commit**（`feat(styles): 建立 DESIGN.md 并按设置卡片重构字幕样式表单组件`）。

---

### 阶段 2：重塑页面壳、预览组件、预设三卡与样式表
- **改动文件**：
  1. 编辑 `video_workbench/web/js/components/subtitle_style_preview.js`：
     - 移除 `render()` 中的三个预览下拉框（文本长度 / 画幅 / 背景已迁入左栏「预览设置」）。
     - 保留 `#styles-canvas-host`、精简提示行、`精确预览` 按钮（`#styles-exact-preview`）与 `#styles-render`、`drawFast()`、`paintExact()`。
  2. 重构 `video_workbench/web/js/pages/styles.js`：
     - 双栏根布局 `.styles__grid2`：左 `#styles-edit`，右 `.styles__col`（内含 `#styles-scope-host` + `#styles-errors-host` + `#styles-preview` + `#styles-list`）。
     - 实现作用域与保存状态卡（含 `#styles-scope-pill`、`#styles-state`、恢复按钮；删除顶部 `.styles__bar` 与「保存」按钮）。
     - 实现预设三卡（`#styles-preset-select` + `#styles-more-btn` / `#styles-more-menu`、`#styles-save-as`、`#styles-reveal`），保留加载态 `"正在读取样式列表…"` 与错误态。
     - 按 §2.5 修好两点：`flush()` 成功局部刷新不重绘表单；`saveAsPreset()` 成功后内存选中新预设且不破坏项目继承态；`destroy()` 清理 document 级菜单关闭监听并 `flush()`。
  3. 重写 `video_workbench/web/css/styles.css`：
     - 纯 `tokens.css` 变量（零硬编码颜色）；双栏 `380px / minmax(0, 1fr)`；`@media (max-width: 1180px)` 改为 `340px / minmax(0, 1fr)`（保两栏不堆叠）。
     - 卡片、组标题、色块、滑条、折叠区、弹出菜单样式，同时检查 `ark` 与 `exhibition` 双皮肤对比度。
- **阶段自检**：
  ```powershell
  node -c video_workbench/web/js/components/subtitle_style_preview.js
  node -c video_workbench/web/js/pages/styles.js
  .venv/Scripts/python.exe scripts/check_colors.py
  ```
- **闸门**：向用户汇报本阶段改动、`check_colors.py` 原始输出与 `git diff --numstat`，**等用户确认后 commit**（`feat(styles): 重塑字幕样式页双栏布局、预览区与预设三卡`）。

---

### 阶段 3：测试同步、截图验收与 `de-slop` 审图（`prove-it`）
- **改动文件**：
  1. 同步 `tests/wb/frontend_test.js`：
     - 预设存在性断言改为查 `#styles-preset-select option[data-preset-id]`（仍断 ≥ 2 项且含圆角预设）。
     - 防呆用例改为通过 `#styles-preset-select` 切换预设、点 `#styles-more-btn` 展开菜单后再验 `#styles-delete`（内置禁用、自定义弹确认框、取消不删、确认才调 `style.delete`）。
     - 补一条断言：切到 `rounded` 模式后主/副字幕组隐藏、「圆角背景」组出现；切回 `ass` 后主/副字幕组恢复。
     - **严禁删除任何原有业务断言**。
  2. 同步 `tests/wb/test_style_preset_rename_ui.py`：
     - `_preset_names` 改为读 `#styles-preset-select option[data-preset-id]` 文本。
     - `_make_and_select` 改为选中 `#styles-preset-select` 对应 `value`，并等待 `window.WB.pages.styles._internals.state.draft.id === preset_id`。
     - 点 `#styles-rename` 前先点 `#styles-more-btn`。
     - 退役 `test_the_name_field_of_a_builtin_preset_is_editable_not_a_dead_box`（原测已被 U7 删除的表单内 `[data-field=name]` 输入框），替换为 `test_new_style_button_creates_and_selects_the_preset`（验证 U10：点 `#styles-save-as` 弹窗建新预设后，下拉框自动选中新预设）。
  3. 检查 `tests/wb/test_styles_real_backend_ui.py` 与 `tests/wb/test_web_tristate.py`（预期零改动全过；若因选择器细节报错，只能适配选择器，不得削弱断言）。
  4. 更新 `scripts/shoot_wb.py`：
     - 修复 `styles` 截图条目（用 `#styles-preset-select` 切预设，精确预览按钮文案为 `'精确预览'`）。
     - 补齐 U12 规定的全部截图场景（输出到 `docs/screenshots/subtitle-style-ui-0.3.6/` 或 `build/shots/styles-redesign/` 供验收审图）：
       1. `styles-global-1440.png`（1440×900，全局默认，`ark`）
       2. `styles-global-1100.png`（1100×720，全局默认，`ark` — 验证最小窗口保两栏且零横滚）
       3. `styles-project-1440.png`（1440×900，项目入口 `#/styles?project_id=p_demo_1`，`ark` — 验证「正在继承全局」作用域卡）
       4. `styles-project-1100.png`（1100×720，项目入口，`ark`）
       5. `styles-rounded-1440.png`（1440×900，切换圆角条模式并展开「高级设置」，`ark` — 验证主副组隐藏 + 圆角组展开）
       6. `styles-global-1440-exhibition.png`（1440×900，全局默认，`exhibition` 浅色皮肤 — 验证双皮肤无破版）
- **全量实测命令（逐条执行并贴原始输出）**：
  ```powershell
  $env:PYTHONIOENCODING="utf-8"
  $env:PATH="C:\Program Files\Git\cmd;$env:PATH"
  .venv/Scripts/python.exe scripts/check_colors.py
  npm run test:wb
  .venv/Scripts/python.exe -m pytest tests/wb -q
  .venv/Scripts/ruff.exe check .
  .venv/Scripts/ruff.exe format --check --diff .
  ```
- **`de-slop` 审图清单（逐张打开截图自查，有毛病当场修再重截）**：
  - 1100×720 下左右两栏无横向滚动条、无控件截断/重叠、预览画面清晰可见。
  - 卡片无图标、无复述型说明、无多余渐变/发光/毛玻璃、无 emoji、无超过 4 种字号。
  - 深浅两套皮肤下边框、文字、按钮、色块、弹出菜单边界清晰。
  - 浏览器控制台零报错（真后端 Playwright 测试 `errors == []` 亦验证此项）。
- **闸门**：按 `prove-it` 格式汇报「做了什么 / 测试原始输出（含 ruff 三数）/ 验收截图 / 没验证到的」，**等用户确认后 commit**（`test(styles): 同步字幕样式页 UI 契约测试与验收截图脚本`）。

---

### 阶段 4：版本发布（仅在阶段 3 获用户明确验收确认后执行）
1. 修改 `video_workbench/__init__.py`：`__version__ = "0.3.5"` → `"0.3.6"`。
2. 复跑版本号相关测试与全量关键回归，确认无版本锁报错。
3. 显式 pathspec 提交：
   ```powershell
   git commit -m "chore(release): 抬版本号 0.3.5 -> 0.3.6" -- video_workbench/__init__.py
   git log --oneline -1
   ```
4. 建 tag 与 GitHub Release（注意本机代理 `http://127.0.0.1:7897`）：
   ```powershell
   $env:HTTP_PROXY="http://127.0.0.1:7897"
   $env:HTTPS_PROXY="http://127.0.0.1:7897"
   git tag -a v0.3.6 -m "v0.3.6: 字幕样式设置页重塑"
   git push origin main --tags
   gh release create v0.3.6 --title "v0.3.6 字幕样式页重塑" --notes "..."
   ```
   *(若当前分支名不是 `main` 或无远端推送权限，先核 `git branch --show-current` 与 `git remote -v`，受阻即汇报用户，不强推。)*

---

## 四、已知风险与非本期观察项

1. **快速预览在圆角模式下的字体读取（既有行为，非本期范围）**：`subtitle_style_preview.js` 的 `drawFast` 目前在圆角模式下仍取 `primary.font` 而不是 `rounded.font`；本期不擅改预览渲染算式，以免引入非预期变更（如需修复另开小单）。
2. **`rounded.primary_box` / `secondary_box`（既有行为）**：后端 `_rounded_record` 尚未对这两个开关分支，但它们是现有 schema 与表单既有字段，本期按 U13 收进圆角组「高级设置」原样保留。
3. **打包版与真 pywebview 桌面窗**：本期 U12 明确以 headless Chrome（mock 截图）+ Playwright 真后端 Chromium + `tests/wb` 全量作为验收面；如需同步产出 PyInstaller 打包 exe 并附进 Release 资产，需用户额外确认（本计划不默认重打 exe）。
