# 切片硬字幕质量与样式渲染闭环修复 · 决策记录

> 状态：**已全部确认封板（D1–D8）**
> 拷打强度：3 档（细问：目标、约束、取舍与默认假设）
> 日期：2026-12-19
> 基线：`main`（`f1b697c`，当前版本 `1.4.0`，目标版本 `1.4.1`）
> 配套施工方案：[plan-subtitle-clip-polish.md](./plan-subtitle-clip-polish.md)
> 关联前置决策：[decisions-subtitle-style.md](./decisions-subtitle-style.md)、[decisions-subtitle-style-ui.md](./decisions-subtitle-style-ui.md)、[decisions-subtitle-ai-v2.md](./decisions-subtitle-ai-v2.md)、[decisions-sublate-ux-clip-v2.md](./decisions-sublate-ux-clip-v2.md)

---

## 一、实测背景与 PoC 证据

实测项目 `【回应信件】找不到“好”工作，考研考公又上不了岸，怎么办？`（`qwen3-asr-1.7b` + `qwen3-forced-aligner-0.6b` + `silero-vad`）导出切片硬字幕时暴露 6 个叠加缺陷：

1. **长段糊屏**：`transcript.json` 共 165 段（平均 98.9 字 / 17.6s，最长 203 字 / 29.8s，165/165 含完整词级时间戳）；未跑 `subtitle.split` 直接切片导致单条字幕 29 秒、折成 7 行糊满半屏。用现有 `subtitle_split._rule_ranges` 在该真实 `transcript.json` 上做只读 PoC：切后 **1276 段、平均 12.8 字 / 2.0s、最长 29 字 / 5.6s**，`empty`/`negative`/`overlap`/`too_long`/`too_many_chars` 全部为 0。
2. **多段去水跨缝重复**：`clip_ranges.remap_segments_for_ranges` 对跨切点长段整句拷贝，实测导出的 ASS 出现相邻两条全文重复且重叠 50ms。
3. **ASS 导出两处静默 Bug**：
   - `subtitles.ass_style_records` 按 `style.layout` 无条件把主字幕 `MarginV` 抬高（`secondary.margin_v + secondary.size + vertical_gap`，例如 `margin_v=3` 被顶成 `129`），单语内容仍悬空；
   - `subtitles._dialogue_body` 在单语（`len(groups) == 1`）时跳过 `_tag_block(records[0])`；且 `_face_tags` 未区分 `border_style`，在 `border_style == 1` 且 `background_opacity > 0`（默认预设 `0.5`）时会错发 `\3a` 把描边变半透明。
4. **切片导出缺去标点**：整片导出已支持 `strip_punctuation`，切片导出三入口（单条/批量/合并）未透传。
5. **快速预览失真**：`StylePreviewCanvas.tsx` 在 `ass` 模式完全忽略 `outline_opacity`、`border_style=3`、`background_color`/`background_opacity`、`shadow_*`、`opacity`、`blur`，导致描边透明度 0 时预览仍画 100% 黑边。
6. **Windows 字体家族名失配**：`service.style_fonts()` 取注册表值名（Full Name，`nameID=4`，如 `舟方日明 不斜`）。实测本机 `ffmpeg`（libass 0.17.5）渲染 4 组对照：`舟方日明 不斜`（`nameID=4`）与 `舟方日明`（`nameID=16`）均回退微软雅黑，**仅 `nameID=1` 家族名 `舟方日明体` / `Sthginkra` 命中字形**；同时 `style_fonts()` 漏扫 `HKCU` 用户级安装字体。

---

## 二、已确认决策（D1–D8）

| 编号 | 议题 | 选择 | 结论与理由 |
|---|---|---|---|
| **D1** | 拷打强度与决策记录 | **3 档（细问）+ 落盘决策记录** | 涉及 ASR 落盘契约、ASS 样式映射与前端画布渲染，落盘决策记录防后续回归或重翻旧账。 |
| **D2** | 本轮修复范围 | **6 项全收** | 长段自动切句与防呆、跨缝字幕裁剪消重、ASS 单语 `MarginV` 与 `BorderStyle` 分流、切片去行尾标点、快速预览对齐、Windows 字体家族名解析，共同构成切片硬字幕质量闭环。 |
| **D3** | 施工交付路径 | **A：落盘决策档 + 施工计划书 + 自包含 Gemini 网页端派活 Prompt** | 本轮只做方案设计与文档落盘，不直接改业务代码；施工包自带精确路径、符号名、红线与验收命令，方便直接交由 Gemini 网页端施工并回本机审查验收。 |
| **D4** | 项 1：长段自动切句与切片台防呆 | **A：双保险（转录自动规则切 + 切片台旧项目告警）** | 1. 在 `core/subtitle_split.py` 抽公共纯函数 `rule_split_segments` 复用现有 `_rule_ranges`（零 LLM、零重复造轮子）；`core/transcriber.py` 在落盘前检测到「含真实 `words` 且存在超长段（超过 `split_max_cjk`/`split_max_en` 或单段 > 12s）」时自动规则切句再写 `transcript.json`/`transcript.srt`/入库（不改旧缓存键，不阻断后续 LLM `subtitle.split`）；<br>2. `service.clip_candidates` 附加只读 `subtitle_health` 摘要；切片台 `ClipPage.tsx` 在选定 `hard` 烧录且 `long_count > 0` 时展示黄色非阻断提示条 + 一键跳字幕页断句，救回历史未断句项目。 |
| **D5** | 项 2：多段去水跨缝字幕消重 | **A：有 `words` 精确裁词，无 `words` 归属最大重叠段 + 交界夹紧** | `clip_ranges.remap_segments_for_ranges` 在 `seg.words` 非空时按 `[clip_start, clip_end]` 精确截取词并重组 `text` 与平移后的 `words`；无 `words` 时每条原字幕仅归属到重叠时长最长的 `range`（绝不跨缝复制两遍）；在 `crossfade_ms > 0` 交界处将前段末条 `end_ms` 夹紧至不晚于后段首条 `start_ms`，消除 50ms 双字叠影。 |
| **D6** | 项 3：ASS 导出契约修正 | **A：单语跳过双语 `MarginV` 抬高 + `BorderStyle` 1/3 严格分流** | 1. 保持 `ass_style_records(style)` 默认行为零破坏既有单测；`format_ass` 检测全部输入段均为单语（无 `len(lines) >= 2`）且 `layout` 为 `original_top`/`translated_top` 时，按单语排布跳过副字幕高度叠加，尊重 `primary.margin_v`；<br>2. `border_style == 1`：`OutlineColour` 使用 `outline_color` + `outline_opacity`，`_face_tags` **不发** `background_opacity` 的 `\3a`（保护默认预设 `background_opacity=0.5` 不污染纯黑描边）；<br>3. `border_style == 3`：`OutlineColour` 使用 `background_color` + `background_opacity`；`_dialogue_body` 在单语路径同样前置 `_tag_block(records[0])`，确保 `opacity` / `blur` 单双语一致生效。 |
| **D7** | 项 4 / 5 / 6 细节口径 | **3 条全采纳** | 1. **项 4**：给 `ClipExportParams` / `ClipExportBatchParams` / `ClipExportMergedParams` 及 `_clip_export_plan` / `_clip_style_ass` 新增可选 `strip_punctuation: bool = False`，切片台导出区（`subtitleMode !== "none"` 时）增加默认关闭的「去除行尾标点」勾选，不改 155 条 `rpc_baseline.txt`；<br>2. **项 5**：`StylePreviewCanvas.tsx` 补齐 `outline_opacity`、`border_style=3` 实心底框（`background_color` + `background_opacity`）、`shadow_color`/`shadow_opacity`/`shadow_distance`、`opacity`、`blur` 的真实绘制；<br>3. **项 6**：`style_fonts()` 同扫 `HKLM` + `HKCU` 注册表字体文件，轻量解析 OpenType `name` 表（`nameID=1`，中文 `0x0804` 优先、无则取英文 `0x0409`，进程内缓存）返回 libass 可命中的家族名；同时维护 `Full Name → Family Name` 进程内映射表，在 ASS 导出与 `style_render` 解析字体时自动兜底老配置里已存的注册表全名（如 `舟方日明 不斜` → `舟方日明体`）。 |
| **D8** | 拆批与发版口径 | **分 2 批核心施工包 + 独立可选 Batch 3（打包/升版）** | Batch 1（Python 后端 4 项 + pytest/ruff/ffmpeg 单帧实测）、Batch 2（React 前端 2 项 + typecheck/单测/视觉核验）；Batch 3（升版 `1.4.0 → 1.4.1`、`CHANGELOG.md`、重编 sidecar 与 `Sublate.exe` 安装包）由本机在前两批独立审查确认后单独执行。 |

---

## 三、不可逾越的仓库硬边界

1. **严禁改动**：`bili_scribe/**` 与 6 份字节锁定 `resources/prompts/*.txt`。
2. **RPC 基线**：不增删 RPC 方法名，`rpc_baseline.txt`（155 条）保持不变；`clip.candidates` 仅做 additive 字段扩展（`subtitle_health`），`clip.export*` 仅加带默认值的可选布尔参数 `strip_punctuation`。
3. **兼容既有样式契约**：内置 `default` / `rounded-default` 预设的视觉观感不变（`decisions-subtitle-style.md` Q20）；双语 ASS 输出（`lines` 含 2 项）的 `MarginV` 抬高与 `\rSecondary` 切换逻辑不变。
4. **前端红线**（`DESIGN.md` + `decisions-sublate-ux-clip-v2.md`）：纯 `tokens.css` 语义变量（零硬编码色值，三套皮肤 `studio`/`ark`/`exhibition` 全覆盖）、零原生 `<select>`、全量双语（`zh-CN.ts` + `en-US*.ts` 零裸中文）、硬禁 `backdrop-filter`。
5. **测试与环境纪律**（`AGENTS.md`）：Python 一律用 `.venv/Scripts/python.exe`；单机同一时刻仅允许 1 个 `pytest` 进程；UI 测试截图一律写 `tmp_path`；`ruff check .` 与 `ruff format --check --diff .` 零新增违规。
