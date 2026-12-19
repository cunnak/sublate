# 切片硬字幕质量与样式渲染闭环修复 · 施工计划与派活手册

> 对应决策记录：[decisions-subtitle-clip-polish.md](./decisions-subtitle-clip-polish.md)（D1–D8 已封板）
> 基线：`main`（`f1b697c`，当前版本 `1.4.0`，目标版本 `1.4.1`）
> 执行方式：分 **Batch 1（后端）→ Batch 2（前端）** 两批交由 Gemini 网页端施工，每批完成后回本机由 AGY 独立审查、跑真机实测门禁并经用户确认后执行本地 `git commit`；**Batch 3（升版与重新打包）** 仅在前两批合入并通过本机验收后执行。

---

## 一、范围与非目标

### 纳入范围（6 项）
1. **转录自动规则切句 + 切片台未断句提示**（`core/subtitle_split.py`、`core/transcriber.py`、`app/service.py`、`desktop/src/pages/ClipPage.tsx`）
2. **多段去水跨缝字幕精确裁词与消重**（`core/clip_ranges.py`）
3. **ASS 导出修复：单语 `MarginV` 不被双语抬高、`BorderStyle` 1/3 分流与单语 `_tag_block`**（`core/subtitles.py`）
4. **切片导出补齐 `strip_punctuation`（去行尾标点）**（`app/service.py`、`desktop/src/pages/ClipPage.tsx`）
5. **快速预览画布与 ASS 真导出视觉对齐**（`desktop/src/pages/settings/styles/StylePreviewCanvas.tsx`）
6. **Windows 字体家族名解析（`nameID=1` + `HKCU` + Full Name 老配置自动兜底）**（`core/fonts.py` 新增或 `infra/fonts.py`、`app/service.py`、`core/subtitles.py`）

### 明确非目标
- 不改 `bili_scribe/**` 与 6 份字节锁定 `resources/prompts/*.txt`。
- 不改 `rpc_baseline.txt` 的 155 条方法集合。
- 不改内置预设 `default` / `rounded-default` 的默认外观，不强行覆盖用户已有 `workbench.json`。
- 不修改 `subtitle.split`（LLM 语义断句）的交互流程与快照回滚契约。
- 不在 Batch 1 / Batch 2 内执行 `git push` 或打包发布。

---

## 二、文件与 Canonical Owner 映射

| 领域 | 唯一 Owner 文件 | 改动摘要 | Anti-Entropy 口径 |
|---|---|---|---|
| 规则切句 | `video_workbench/core/subtitle_split.py` | 导出公共纯函数 `rule_split_segments(segments, *, max_cjk=22, max_en=16)`，直接复用 `_build_stream` + `_rule_ranges` + `_pieces_from_breaks` | **复用唯一 owner**，严禁在 `transcriber.py` 复制第二套断句逻辑 |
| 转录后处理 | `video_workbench/core/transcriber.py` | `make_transcribe_handler` 落盘前：当 `segments` 含真实 `words`（非空且不带 `unaligned_words`）且存在超长段（`_is_long` 或单段 `> 12_000ms`）时，调用 `rule_split_segments` 写回 `transcript.json`、`transcript.srt` 并入库 | 仅对新转录生效，不破坏 `cache_key` |
| 跨缝字幕映射 | `video_workbench/core/clip_ranges.py` | 升级 `remap_segments_for_ranges`：有 `words` 按 `[clip_start, clip_end]` 精确裁词重组 `text`/`words`；无 `words` 按最大重叠时长归属单一 `range`；`crossfade_ms > 0` 时夹紧相邻段边界消除 50ms 叠字 | 原位修复唯一 owner |
| ASS 样式映射 | `video_workbench/core/subtitles.py` | ① `_face_record` / `_face_tags` 按 `border_style == 1` vs `3` 严格分流；② `_dialogue_body` 单语路径保留 `_tag_block(records[0])`；③ `format_ass` 检测全片无双语行时按单语排布跳过双语 `MarginV` 抬高；④ 写入 `Fontname` 前走字体别名归一（如传入映射回调或 `resolve_font_family`） | `core/subtitles.py` 继续为 ASS 唯一 owner |
| Windows 字体解析 | `video_workbench/infra/fonts.py`（新轻量模块，避免继续撑大 14k 行 `service.py`） | 同扫 `HKLM` + `HKCU` 注册表字体项，轻量读取 TTF/OTF/TTC 的 OpenType `name` 表（`nameID=1` 家族名，中文 `0x0804` 优先、英文 `0x0409` 兜底；同时建立 `Full Name (nameID=4) / Registry Name → Family Name` 映射，进程内 `lru_cache`）；非 Windows 安全降级 | 防膨胀契约：不往 `service.py` 塞二进制解析 |
| 服务层接线 | `video_workbench/app/service.py` | ① `style_fonts()` 委托 `infra/fonts.py`；② `_clip_style_ass` / `style_render` / `subtitle_export` 在导出 ASS 前对 `style` 字体做 `resolve_font_family` 兜底；③ `ClipExportParams` / `ClipExportBatchParams` / `ClipExportMergedParams` + `_clip_export_plan` + `_clip_style_ass` 透传 `strip_punctuation: bool = False`（含文件名缓存防撞，带去标点标记如 `_nopunct`）；④ `clip_candidates` 附加只读 `subtitle_health` | `service.py` 只做薄委托与参数接线 |
| 预览画布 | `desktop/src/pages/settings/styles/StylePreviewCanvas.tsx` | `ass` 模式完整绘制 `opacity`、`blur`、`shadow_color`/`shadow_opacity`/`shadow_distance`、`border_style == 1`（`outline_color` + `outline_opacity` + `outline_width`）与 `border_style == 3`（`background_color` + `background_opacity` 实心底框） | 预览渲染唯一 owner |
| 切片台前端 | `desktop/src/pages/ClipPage.tsx`、`desktop/src/pages/clip/clip-logic.ts`、`desktop/src/i18n/zh-CN.ts`、`desktop/src/i18n/en-US-pages.ts`（或对应 en-US 文件） | ① 解析 `subtitle_health`；当 `subtitleMode === "hard"` 且 `longCount > 0` 时在导出区渲染黄色非阻断提示条（用 `tokens.css` 语义变量）+ 一键切到字幕页按钮；② `subtitleMode !== "none"` 时渲染默认关闭的「去除行尾标点」勾选并透传给 `clip.export` / `clip.export.batch` / `clip.export.merged` | 全量双语、纯语义变量、零原生 `<select>` |

---

## 三、分批执行与验收清单

### Batch 1：Python 后端（项 1 后端 + 项 2 + 项 3 + 项 4 后端 + 项 6）

**涉及文件**：
- `video_workbench/core/subtitle_split.py`
- `video_workbench/core/transcriber.py`
- `video_workbench/core/clip_ranges.py`
- `video_workbench/core/subtitles.py`
- `video_workbench/infra/fonts.py`（新增）
- `video_workbench/app/service.py`
- 测试：`tests/wb/test_subtitle_split.py`（或对应 split 测试）、`tests/wb/test_clip_ranges_and_schema.py`、`tests/wb/test_export.py`、`tests/wb/test_styles.py`、`tests/wb/test_subtitle_wrap.py`、新增 `tests/wb/test_fonts.py`

**关键实现细节与边界**：
1. `rule_split_segments(segments, *, max_cjk=22, max_en=16)`:
   - 仅当输入存在有效 `words` 且任一段超长（`_is_long(text, max_cjk, max_en)` 或 `end_ms - start_ms > subtitles.MAX_SEGMENT_MS`）时执行切分；不满足条件原样返回，保证短句/无词级字幕零副作用。
   - **注意不切带有 `unaligned_words` 标记的估算词**（避免拿线性插值伪造的词时间戳做自动切分）。
   - `transcriber.py` 传入 `cfg_subtitle` 的 `split_max_cjk` / `split_max_en`（若假 cfg 无该属性，兜底 `22` / `16`）；切分后同步覆盖写回 `transcript.json` 与 `transcript.srt`，并把切后 `segments` 传给 `_finish` 与 `write_cache`。
2. `clip_ranges.remap_segments_for_ranges`:
   - 有 `words` 时：筛选与 `[clip_start, clip_end]` 有交集（或中点落入区间）的词，将词时间平移至 `offset + (max(ws, range_start) - range_start)`，按中英拼接规则重算 `text`（中文不加空格、保留原有词自带前导空格或连续拉丁词间补空格），若裁后文本为空则跳过。
   - 无 `words` 时：先为每条原 `seg` 计算与各 `range` 的重叠毫秒数，仅将其分配给重叠最长的那一个 `range`（平票取较早 `range`），绝不跨缝复制两遍。
   - `crossfade_ms > 0` 时：对最终结果按 `(start_ms, end_ms)` 整理，若属于不同 `range` 的相邻两条发生 `prev.end_ms > curr.start_ms`（重叠 ≤ `crossfade_ms`），将 `prev.end_ms` 夹紧至 `max(prev.start_ms + 1, curr.start_ms)`。
3. `subtitles.py`:
   - `_face_record`:
     - `border_style = int(face.get("border_style") or 1)`
     - 当 `border_style == 3` 时，`outline_color = str(face.get("background_color") or "#000000")`，`outline_alpha = float(face.get("background_opacity", 0.5))`；
     - 当 `border_style == 1` 时，`outline_color = str(face.get("outline_color") or "#000000")`，`outline_alpha = float(face.get("outline_opacity", 1.0))`。
   - `_face_tags`: **移除对 `background_opacity` 发 `\3a` 的重复逻辑**（`BorderStyle=3` 已通过 `Style:` 行的 `OutlineColour` 精确表达颜色与透明度，`BorderStyle=1` 更不该用 `\3a` 污染描边透明度！）；保留 `opacity < 1.0` 的 `\alpha` 与 `blur > 0` 的 `\blur`。
   - `_dialogue_body`: 在 `len(records) < 2 or len(groups) == 1` 分支**加上 `lead = _tag_block(records[0])`**（无标签时为空串，零影响既有无标签测试；有 `blur`/`opacity` 时单语立即生效）。
   - `format_ass`:
     - 先归一 `normalized = normalize(segments)`，判断 `has_bilingual = any(isinstance(seg.get("lines"), list) and len([x for x in seg["lines"] if str(x).strip()]) >= 2 for seg in normalized)`。
     - 当 `not has_bilingual` 且 `style` 为 v2 且 `mode != "rounded"` 且 `layout in ("original_top", "translated_top")` 时，调用 `ass_style_records(style, height=height, layout="original_only")`（保留 `ass_style_records(style)` 默认签名与行为，双语测试零破坏，单语导出严格遵守 `primary.margin_v`）。
4. `infra/fonts.py`:
   - 读取 `HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts` 与 `HKCU\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts`；
   - 根据注册表值定位字体文件（相对名补 `C:\Windows\Fonts\` 或 `%LOCALAPPDATA%\Microsoft\Windows\Fonts\`）；
   - 仅读取文件头与 OpenType `name` 表（支持 `.ttf`/`.otf` 与 `.ttc` 首字体），提取 `nameID=1`（优先 `pid=3, lid=0x0804` 简体中文，其次 `pid=3, lid=0x0409` 英文）作为规范家族名，并提取 `nameID=4`（Full Name）、`nameID=16`（Typographic Family）与注册表去括号名建立大小写无关的别名映射表；解析失败安全回退到原注册表名；
   - 提供 `list_font_families() -> list[str]` 与 `resolve_font_family(name: str) -> str`（进程内缓存）。
   - `service.style_fonts()` 改调 `list_font_families()`；`subtitles.format_ass` 或 `service` 在调用 `format_ass` 前将 `primary.font`/`secondary.font`/`rounded.font` 过一遍 `resolve_font_family`。
5. `service.py` 切片去标点 + `subtitle_health`:
   - `ClipExportParams` / `ClipExportBatchParams` / `ClipExportMergedParams` 新增 `strip_punctuation: bool = False`；
   - `clip_export` / `clip_export_batch` / `clip_export_merged` / `_clip_export_plan` 透传到 `_clip_style_ass(..., strip_punctuation=strip_punctuation)`，再传给 `subtitles.format_ass(..., strip_punctuation=strip_punctuation)`；为避免同样式开/关去标点覆盖同名临时 `.ass`，开去标点时文件名附 `.nopunct`；
   - `clip_candidates` 返回增加 `"subtitle_health": {"count": len(segments), "long_count": ..., "max_chars": ..., "max_dur_ms": ...}`（判定阈值：单段 `> 44` 字或时长 `> 12_000ms`）。

**Batch 1 验收命令（本机执行）**：
```powershell
$env:PYTHONIOENCODING = "utf-8"
.venv\Scripts\python.exe -m pytest tests/wb/test_export.py tests/wb/test_styles.py tests/wb/test_subtitle_wrap.py tests/wb/test_clip_ranges_and_schema.py tests/wb/test_fonts.py -q
.venv\Scripts\ruff.exe check video_workbench tests/wb
.venv\Scripts\ruff.exe format --check --diff video_workbench tests/wb
```
外加实测闭环：用本机 `ffmpeg` 渲染 3 张真帧对比验证（① `舟方日明 不斜` 自动映射命中 `舟方日明体`；② `border_style=3` + `background_opacity=0.6` 单语渲染出半透明底框；③ `border_style=1` 默认预设黑描边保持 100% 不透明且单语 `MarginV` 未被抬高）。

---

### Batch 2：React 前端（项 1 提示条 + 项 4 勾选 + 项 5 预览画布对齐）

**涉及文件**：
- `desktop/src/pages/settings/styles/StylePreviewCanvas.tsx`
- `desktop/src/pages/clip/clip-logic.ts`
- `desktop/src/pages/ClipPage.tsx`
- `desktop/src/styles/business-pages.css`（如需极简提示条样式，纯 `tokens.css` 变量）
- `desktop/src/i18n/zh-CN.ts` 与 `desktop/src/i18n/en-US-pages.ts`（同步补齐双语 key，零裸中文）
- 测试：`desktop/tests/unit/unit-checks.mjs`（补齐 `toClipPayload` 解析 `subtitle_health` 与导出参数断言）

**关键实现细节与边界**：
1. `StylePreviewCanvas.tsx`（`ass` 分支）：
   - 先把 `rgba(hex, alpha)` 封装成纯函数（零硬编码主题色，颜色全部来自 `face.*` 用户配置）；
   - 应用 `face.opacity`（`globalAlpha` 或文字色 alpha）与 `face.blur > 0`（`context.filter = "blur(...px)"`，画完立即复位 `"none"`）；
   - **`face.border_style === 3`（实心底框）**：先按 `measured.width` + `face.outline_width * scale` 扩边画矩形底框（填充 `face.background_color` + `face.background_opacity`；若 `background_opacity <= 0` 则不画框，真实呈现裸字！），不再误画 `strokeText`；
   - **`face.border_style === 1`（描边+阴影）**：
     - 若 `face.shadow_distance > 0 && face.shadow_opacity > 0`，先设置 `shadowColor`（`face.shadow_color` + `face.shadow_opacity`）、`shadowOffsetX/Y = face.shadow_distance * scale`；
     - 仅当 `face.outline_width > 0 && face.outline_opacity > 0` 时调用 `strokeText`（使用 `face.outline_color` + `face.outline_opacity`、`lineJoin = "round"`）；当 `outline_opacity === 0` 时彻底不描边；
   - 阴影画完及时清零 `shadowColor = "transparent"`，避免污染后续文字或背景。
2. `ClipPage.tsx` + `clip-logic.ts`:
   - `ClipPayload` 新增 `subtitleHealth: { count: number; longCount: number; maxChars: number; maxDurMs: number }`；
   - 导出区在 `subtitleMode === "hard"` 且 `payload.subtitleHealth.longCount > 0` 时，显示紧凑单行黄色提示条（`data-testid="clip-long-sub-warn"`，纯 `tokens.css` 告警色变量），说明「检测到 N 条超长字幕（最长 M 字），硬烧可能遮挡画面」并提供「去字幕页断句」按钮（触发工作区切到 `subtitle` 阶段，复用既有导航机制，不新造路由系统）；
   - `subtitleMode !== "none"` 时，在样式下拉下方增加默认关闭的「去除行尾标点」勾选（`data-testid="clip-strip-punctuation"`），并透传 `strip_punctuation: stripPunctuation` 给 `clip.export`、`clip.export.batch`、`clip.export.merged`。

**Batch 2 验收命令（本机执行）**：
```powershell
cd desktop
npm run typecheck
npm run test
npm run build
```
并在本机跑全量回归 `.venv\Scripts\python.exe -m pytest tests/wb -q`（独占单进程）+ 真界面对比检查（样式页拖 `outline_opacity` 到 `0` 预览描边即时消失、切 `border_style=3` 显示真实底框、切片台打开 `【回应信件】` 选硬烧时出现超长字幕提示条）。

---

### Batch 3（独立可选，本机验完前两批后执行）：升版与重新打包

1. 升版本号 `1.4.0 → 1.4.1`（`video_workbench/__init__.py`、`desktop/package.json` 及相关版本锁）并补写 `CHANGELOG.md`。
2. 重编 Python sidecar 与 Electron 安装包（`npm run package:nsis`），更新安装到 `C:\Users\b1596\AppData\Local\Programs\Sublate\`，确保双击桌面快捷方式运行的是修复后的新版本。
3. 经用户确认后执行本地 `git commit`（按需建 tag/release）。

---

## 四、给 Gemini 网页端的自包含施工派活 Prompt

> 使用方式：先发 **Prompt 1（Batch 1 后端）**，拿到代码改动合入本机后跑完 Batch 1 验收并确认，再发 **Prompt 2（Batch 2 前端）**。若你的 Gemini 网页端未直接挂载仓库，把下面「需先提供的文件」一并贴进去即可。

### Prompt 1：Batch 1 — Python 后端施工包

```markdown
你是 Sublate（video_workbench）仓库的后端工程师。请严格按 `docs/decisions-subtitle-clip-polish.md`（D1–D8）与 `docs/plan-subtitle-clip-polish.md` 的 **Batch 1** 规格完成以下 5 处后端改造与配套单测。

### 仓库铁律（必须严格遵守，违反即打回）
1. **严禁修改**：`bili_scribe/**` 与 6 份字节锁定文件 `video_workbench/resources/prompts/*.txt`。
2. **RPC 基线不可变**：不增删任何 RPC 方法名（`rpc_baseline.txt` 维持 155 条）；仅做 additive 字段与可选参数扩展。
3. **兼容性**：保持 `ass_style_records(style)` 默认签名与双语行为不变；保持内置 `default`/`rounded-default` 预设既有视觉观感不变；保持 `transcriber.cache_key()` 不破坏旧缓存。
4. **代码风格**：Python 3.10+ 语法（见 `ruff.toml`），符合 `ruff check` 与 `ruff format`；不把大段解析逻辑塞进 `service.py`（字体二进制解析独立为 `video_workbench/infra/fonts.py`）。

### 改造清单（精确到符号）
1. **`video_workbench/core/subtitle_split.py`**
   - 导出公共纯函数 `rule_split_segments(segments: list[dict[str, Any]], *, max_cjk: int = 22, max_en: int = 16, max_segment_ms: int = subtitles.MAX_SEGMENT_MS) -> list[dict[str, Any]]`。
   - 复用本模块已有 `_build_stream` + `_rule_ranges` + `_pieces_from_breaks` + `_is_long`，严禁复制第二套断句逻辑。
   - 触发门槛：仅当输入存在有效 `words`（且不包含 `qa_flags` 含 `unaligned_words` 的估算词）且至少有一段超长（`_is_long` 或 `end_ms - start_ms > max_segment_ms`）时执行切分；否则原样返回（经 `subtitles.normalize`）。
2. **`video_workbench/core/transcriber.py`**
   - 在 `make_transcribe_handler` 完成 worker 产出并加载 `segments` 后、落正式文件与入库 `_finish` 前：调用 `subtitle_split.rule_split_segments(segments, max_cjk=..., max_en=...)`（从配置取 `split_max_cjk`/`split_max_en`，无则兜底 `22`/`16`）。
   - 若段数发生变化，同步将切分后的 `segments` 写回 `transcript.json`（保留原顶层字段如 `language`）并重写 `transcript.srt`（`format_srt(segments)`），再执行 `write_cache` 与 `_finish`。
3. **`video_workbench/core/clip_ranges.py`**
   - 修复 `remap_segments_for_ranges(segments, ranges, *, crossfade_ms=0)` 跨切点整句复制 Bug：
     - 有 `words` 时：仅保留落入 `[clip_start, clip_end]` 的词（按词时间区间与 `[clip_start, clip_end]` 交集或中点判定），平移词时间戳到新时间轴并重构 `text`（CJK 间不加空格，保留原有词前导空格或拉丁词间补空格）；裁后文本为空则跳过。
     - 无 `words` 时：计算原 `seg` 与各 `range` 的交集时长，只归属到交集最长的单个 `range`（平票取先者），绝不跨缝复制两遍。
     - 当 `crossfade_ms > 0` 时：对跨相邻 `range` 边界且发生时间重叠的连续两段，将前段 `end_ms` 夹紧到 `max(prev.start_ms + 1, curr.start_ms)`，消除 50ms 双字叠影。
4. **`video_workbench/core/subtitles.py`**
   - `_face_record`：按 `border_style` 分流——`border_style == 3` 时 `outline_color` 取 `face.background_color`、`outline_alpha` 取 `face.background_opacity`；`border_style == 1` 时 `outline_color` 取 `face.outline_color`、`outline_alpha` 取 `face.outline_opacity`。
   - `_face_tags`：删除基于 `background_opacity` 生成 `\3a` 的代码（避免 `BorderStyle=1` 下默认 `background_opacity=0.5` 把黑描边变半透明；`BorderStyle=3` 已由 `OutlineColour` 精确表达），保留 `opacity < 1.0`（`\alpha`）与 `blur > 0`（`\blur`）。
   - `_dialogue_body`：在 `len(records) < 2 or len(groups) == 1` 的单语分支前置 `lead = _tag_block(records[0])`（无标签时为空串）。
   - `format_ass`：先对 `segments` 归一并判断 `has_bilingual`（是否存在任意段 `lines` 去空后 `>= 2` 行）；当 `not has_bilingual`、样式为 v2、`mode != "rounded"` 且 `layout in ("original_top", "translated_top")` 时，调用 `ass_style_records(style, height=height, layout="original_only")`，确保单语字幕严格遵守 `primary.margin_v` 不被双语逻辑抬高。
5. **`video_workbench/infra/fonts.py`（新增） + `video_workbench/app/service.py`**
   - 在 `infra/fonts.py` 实现 Windows 字体家族名解析：同时扫描 `HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts` 与 `HKCU\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts`，轻量解析 TTF/OTF/TTC 文件头 OpenType `name` 表，提取 `nameID=1`（优先 `lid=0x0804`，其次 `0x0409`）作为 libass 可命中家族名；同时收集 `nameID=4`（Full Name）、`nameID=16` 与注册表名建立大小写不敏感的 `alias -> family` 映射（进程内缓存，解析失败安全回退，非 Windows 返回空）。
   - `service.style_fonts()` 改走 `infra/fonts.py`；在 `_clip_style_ass`、`style_render`、`subtitle_export` 生成 ASS 前，对样式中 `primary.font`/`secondary.font`/`rounded.font` 调用 `resolve_font_family` 兜底老配置（如 `舟方日明 不斜` -> `舟方日明体`）。
   - 给 `ClipExportParams`、`ClipExportBatchParams`、`ClipExportMergedParams` 及 `clip_export`、`clip_export_batch`、`clip_export_merged`、`_clip_export_plan`、`_clip_style_ass` 透传可选 `strip_punctuation: bool = False`，写入 `format_ass(..., strip_punctuation=strip_punctuation)`（开启时临时 `.ass` 文件名加 `.nopunct` 防碰撞）。
   - 在 `clip_candidates` 返回体增加 additive 字段 `subtitle_health: {"count", "long_count", "max_chars", "max_dur_ms"}`（单段 `> 44` 字或 `> 12_000ms` 计入 `long_count`）。

### 配套测试要求
- 为上述 5 处改造全部补充可离线运行的 `pytest` 用例（含：超长段规则切分与 `unaligned_words` 跳过、跨缝裁词与无词消重及 crossfade 夹紧、单语 `MarginV` 与 `BorderStyle` 1/3 与单语 `\blur`/`\alpha`、切片 `strip_punctuation`、`infra/fonts.py` 解析合成最小 OpenType `name` 表与 Full Name 映射）。
- 如你是输出补丁而非直接操作环境，请按文件输出完整可应用的 unified diff 或逐文件精确改动说明，并列出需要运行的验证命令：
  - `.venv/Scripts/python.exe -m pytest tests/wb/test_export.py tests/wb/test_styles.py tests/wb/test_subtitle_wrap.py tests/wb/test_clip_ranges_and_schema.py tests/wb/test_fonts.py -q`
  - `.venv/Scripts/ruff.exe check video_workbench tests/wb`
  - `.venv/Scripts/ruff.exe format --check --diff video_workbench tests/wb`
```

---

### Prompt 2：Batch 2 — React 前端施工包

```markdown
你是 Sublate（`desktop/` Electron + React + TypeScript）的前端工程师。Batch 1 后端已就绪（`clip.candidates` 返回 `subtitle_health`，`clip.export*` 支持 `strip_punctuation`，ASS 导出已对齐 `BorderStyle` 1/3 与 `outline_opacity`/`background_opacity`/`shadow_*`/`opacity`/`blur`）。请按 `docs/decisions-subtitle-clip-polish.md`（D4/D7）与 `docs/plan-subtitle-clip-polish.md` 的 **Batch 2** 完成前端改造与单测。

### 设计与工程红线（违反即打回）
1. **严守 `DESIGN.md`**：禁止硬编码任何界面色值（提示条/按钮/文字全部使用 `desktop/src/styles/tokens.css` 语义变量，兼容 `studio`/`ark`/`exhibition` 三套皮肤）；字幕内容自身的用户配色（`face.color` 等）除外。
2. **零原生 `<select>`**，硬禁 `backdrop-filter`，禁止新增冗余大块说明文案（遵守 `de-slop` 极简原则）。
3. **全量双语**：所有新增界面文案必须同步写入 `desktop/src/i18n/zh-CN.ts` 与英文词典（`desktop/src/i18n/en-US-pages.ts`），严禁在 `.tsx` 中写裸中文。

### 改造清单
1. **`desktop/src/pages/settings/styles/StylePreviewCanvas.tsx`**
   - 在 `ass` 渲染分支实现与后端 ASS 一致的视觉呈现：
     - 辅助纯函数 `hexToRgba(hex, alpha)`，正确钳制 `[0, 1]`。
     - 应用文字 `face.opacity` 与 `face.blur > 0`（绘制前设 `context.filter = \`blur(${face.blur * scale}px)\``，绘制后立刻恢复 `"none"`）。
     - **`face.border_style === 3`（实心底框）**：当 `face.background_opacity > 0` 时，按文本实测宽度 + `face.outline_width * scale` 扩边绘制矩形底框（填充 `hexToRgba(face.background_color, face.background_opacity)`）；当 `background_opacity <= 0` 时不画底框也不画描边。
     - **`face.border_style === 1`（描边 + 阴影）**：
       - 若 `face.shadow_distance > 0 && face.shadow_opacity > 0`，应用 `shadowColor = hexToRgba(face.shadow_color, face.shadow_opacity)`、`shadowOffsetX/Y = face.shadow_distance * scale`；
       - 仅当 `face.outline_width > 0 && face.outline_opacity > 0` 时执行 `strokeText`（`strokeStyle = hexToRgba(face.outline_color, face.outline_opacity)`、`lineJoin = "round"`）；`outline_opacity === 0` 时彻底不描边。
     - 每次绘制后复位 `shadowColor = "transparent"`、`shadowOffsetX = 0`、`shadowOffsetY = 0`、`globalAlpha = 1`、`filter = "none"`。
2. **`desktop/src/pages/clip/clip-logic.ts` & `desktop/src/pages/ClipPage.tsx`**
   - 在 `ClipPayload` 与 `toClipPayload` 中解析后端新增的 `subtitle_health` 为 `subtitleHealth: { count, longCount, maxChars, maxDurMs }`（缺省全 0，兼容旧后端）。
   - 在 `ClipPage.tsx` 导出 Inspector 面板（`data-testid="clip-export-section"`）：
     - 当 `subtitleMode === "hard"` 且 `payload.subtitleHealth.longCount > 0` 时，渲染紧凑单行告警条（`data-testid="clip-long-sub-warn"`，不阻断导出）+ 「去字幕页断句」操作按钮（复用工作区现有切阶段方式跳到 `subtitle` 阶段）。
     - 当 `subtitleMode !== "none"` 时，在样式选择下方增加默认关闭的「去除行尾标点」勾选（`data-testid="clip-strip-punctuation"`），并把 `strip_punctuation: stripPunctuation` 透传给 `clip.export`、`clip.export.batch`、`clip.export.merged`。
3. **双语与单测**
   - 同步补充 `desktop/src/i18n/zh-CN.ts` 与 `desktop/src/i18n/en-US-pages.ts` 对应 key。
   - 在 `desktop/tests/unit/unit-checks.mjs` 补充 `toClipPayload` 解析 `subtitle_health` 与边界兜底测试。

### 验收命令
- `cd desktop && npm run typecheck`
- `cd desktop && npm run test`
- `cd desktop && npm run build`
```
