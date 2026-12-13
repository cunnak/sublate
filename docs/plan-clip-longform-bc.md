# Sublate 切片台长录播 AI 自动选片（B + C 全栈改造）· 施工级改造方案

> 决策基线：[decisions-clip-longform-bc.md](./decisions-clip-longform-bc.md)（#1 – #12 全量封板）
> 仓库规范基线：[AGENTS.md](../AGENTS.md)、[decisions-sublate-parity.md](./decisions-sublate-parity.md)
> 适用范围：Python Sidecar（`video_workbench/**`）+ Electron/React 前端（`desktop/shared/**`、`desktop/src/**`）+ 测试与验收门禁（`tests/wb/**`、`desktop/e2e/**`）

---

## 1. 改造目标与核心不变量

将 Sublate 切片台从「单次 600 行抽样 + 480s 封顶的单窗口挑片段工具」升级为面向 **1h–5h 长录播/讲座/直播** 的 **全栈自动分章与多段去水粗剪台**，同时无损兼容 5–20 分钟短视频的轻量快跑。

### 必须死守的 6 条系统不变量

1. **类型兼容不变量（#1）**：不引入第三种主 `kind`，全栈仍只认 `segment`（升级为「观点章节」，无 8 分钟硬截断）与 `highlight`（短高光，通过 `parent_id` 可选挂靠到所属 `segment`）。
2. **多段区间有序不变量（#9）**：任何候选的有效播放区间列表 `ranges: list[ClipRange]` 必须满足：
   - 至少 1 段，单段候选 `ranges == [{"start_ms": start_ms, "end_ms": end_ms}]`；
   - 严格升序且互不重叠：`r[i].start_ms < r[i].end_ms <= r[i+1].start_ms`；
   - 数据库列 `start_ms` / `end_ms` 恒等于外包络 `ranges[0].start_ms` / `ranges[-1].end_ms`，保证旧排序、索引与外围逻辑零破坏。
3. **有效时长不变量**：导出估算、时长校验、文案/字幕/封面统计一律基于 `effective_duration_ms = sum(r.end_ms - r.start_ms for r in ranges)`，而非外包络 `end_ms - start_ms`。
4. **作用域与人工保护不变量（#8）**：`status == "locked"` 与 `source == "manual"` 在任何 AI 分析/分章/去水/高光重跑中**绝对不可删除或覆写**；局部单章操作绝不触碰其他章节。
5. **去水可逆不变量（#6）**：每次 AI 去水前，把未去水的原始整章区间写入 `notes.original_ranges`（仅首次去水记录，反复换档去水始终保留最初整章边界），支持「一键还原未去水」。
6. **防膨胀与窄域交付不变量（#12）**：禁止修改字节锁定的 `core/summary/summarizer.py`、`core/summary/roles.py`、`resources/prompts/*.txt`；按 5 个可独立验收的纵向批次落地，每批过清零锁 + 业务闭环断言并经用户确认后再 `git commit`。

---

## 2. 数据层与配置层改造（Schema v8 → v9 + ClipConfig + Danmaku）

### 2.1 数据库迁移（`video_workbench/infra/db.py` & `repo.py`）

- `SCHEMA_VERSION` 从 `8` 升至 `9`，在 `_ALL_COLUMN_BUCKETS` 末尾新增 `_V9_COLUMNS`（自动触发迁移前 DB 备份）：
  ```python
  _V9_COLUMNS = {
      "wb_candidate": {
          "parent_id": "TEXT",     # highlight 所属 segment 的 id；顶级 segment 或独立 highlight 为 NULL
          "ranges_json": "TEXT",   # JSON 数组：[{"start_ms": int, "end_ms": int, "label": str, "reason": str}]
      },
  }
  ```
- 新增索引（幂等 `CREATE INDEX IF NOT EXISTS`）：
  `idx_wb_candidate_parent ON wb_candidate(project_id, parent_id)`
- `repo._candidate_row(row)` 统一归一化返回字段：
  - `parent_id: str | None`
  - `ranges: list[dict[str, Any]]`（若 `ranges_json` 为空或非法，自动回退为 `[{"start_ms": row["start_ms"], "end_ms": row["end_ms"]}]`）
  - `effective_ms: int`（实时计算各段之和）
  - `is_multi_range: bool`（`len(ranges) > 1`）
  - `compacted: bool`（是否存在 `notes.original_ranges` 且与当前 `ranges` 不同）
- `repo.candidate_insert / candidate_update`：
  - 写入 `ranges` 时自动校验并规整为严格升序不重叠数组，同步回写 `start_ms = ranges[0]["start_ms"]`、`end_ms = ranges[-1]["end_ms"]`。
- `repo.candidate_clear` 扩展作用域过滤参数：
  - `candidate_clear(project_id, *, keep_locked=True, kinds=None, parent_id=None, exclude_origins=None)`：
    - 全片重分章：清未锁定 AI 候选（默认保留 `origin == "topic_compile"` 或由参数控制，避免重分章误杀用户手动捞出的专题聚合片）；
    - 单章重挑高光：`kinds=["highlight"], parent_id=chapter_id`，只清该章下未锁定高光。

### 2.2 `ClipConfig` 配置扩充与真消费（`video_workbench/config.py`）

保留全部既有字段并真正接入运行链路，同时新增 B+C 参数（均纳入配置校验与设置页暴露）：

```python
@dataclass
class ClipConfig:
    highlight_min_seconds: int = 15
    highlight_max_seconds: int = 90
    segment_min_seconds: int = 120
    segment_max_seconds: int = 1800         # 放宽默认软上限至 30 分钟（分块分章模式不再硬截尾，仅做异常兜底）
    candidate_count: int = 12
    snap_tolerance_ms: int = 2000
    # --- 新增（B + C）---
    analyze_mode: str = "auto"              # "auto" | "single" | "chunked"（auto: 字幕>600行或时长>20min 走 chunked）
    chunk_minutes: int = 15                 # 分块分章每块时长（10–25 分钟）
    chunk_overlap_seconds: int = 90         # 相邻分块重叠区（防止跨块边界观点被撕裂）
    compact_level: str = "light"            # 去水默认档位："light" | "standard" | "aggressive"（#6 默认轻度）
    compact_min_keep_seconds: int = 15      # 防鬼畜护栏：最小保留子段时长（#6 默认 15s）
    compact_min_cut_gap_seconds: int = 4    # 防鬼畜护栏：相邻保留段切除空隙 < 4s 则自动合并（#6 默认 4s）
    compact_max_ranges: int = 10            # 单章最大拆分段数上限（超出按最短空隙合并）
    seam_crossfade_ms: int = 50             # 多段直出音频接缝微交叉淡化（#10 默认 50ms，0–300ms）
    # --- 既有导出/竖屏/音频字段不变 ---
    vertical_mode: str = "center"
    follow_enhance: bool = True
    bgm_volume: float = 0.25
    bgm_duck: bool = True
    fade_ms: int = 0
```

> **兼容注意**：旧 `config.yaml` 里如果历史显式写了 `segment_max_seconds: 480`，在 `chunked` 模式下「观点章节」遵循“语义完整优先、不硬截断尾巴”原则，只在 `single` 轻量模式按 `segment_max_seconds` 软约束并记 `notes`，不再粗暴截断长论证。

### 2.3 弹幕热度真源补齐（`video_workbench/core/danmaku.py` & `app/service.py`）

- 现状缺陷：`danmaku.json` 只存了 400 条给总结台看的抽样纯文本字符串，丢失了全量时间分布；`_analyze_job` 也未向 `clipper.generate` 传入 `danmaku`。
- 修复方案：
  1. `danmaku.build_payload(parsed, ...)` 在返回的 JSON 里新增 `buckets_5s: dict[str, int]`（键为 5 秒桶起点毫秒字符串，值为该桶内全量弹幕条数，体积仅几 KB，不膨胀磁盘）以及 `has_timeline: bool`。
  2. 新增 `danmaku.load_heat_buckets(project_root) -> tuple[dict[int, int], int]`：
     - 优先读 `danmaku.json` 的 `buckets_5s`；
     - 若是老缓存缺 `buckets_5s`，则自动回退读项目目录下本地 `.xml`（`read_local_xml`）现算 5 秒桶并静默回填 `buckets_5s`；
     - 若项目为 B 站来源且 `cfg.collect.danmaku.enabled == True` 且尚无缓存，在 `_analyze_job` 中允许静默拉一次在线 XML 建缓存（失败不阻断选片，只记 `notes`）。
  3. `clipper.generate` / `clip_longform` 统一接收 `heat_buckets: dict[int, int]`，真正激活 0–10 分的弹幕热度加权与提示词热度点位摘要。

---

## 3. 核心算法与提示词流水线设计

为避免把 `clipper.py`（已 863 行）撑爆触发仓库文件膨胀问题，拆出 **两个专注新模块** + **3 个新提示词模板**：

- 新增 `video_workbench/core/clip_ranges.py`（纯函数领域层，零 IO）：
  - `normalize_ranges(ranges, *, duration_ms)`：严格升序、去重叠、去零长。
  - `snap_ranges(ranges, segments, *, tolerance_ms, min_keep_ms, min_cut_gap_ms, max_ranges)`：逐段 `trim_silence` + 句边界吸附 + 小于 `min_cut_gap_ms`（4s）的切除空隙合并 + 小于 `min_keep_ms`（15s）的碎片丢弃/合并 + 超 `max_ranges` 按最小空隙合并。
  - `ranges_hash(ranges) -> str`：稳定短哈希，供导出幂等指纹与字幕缓存文件名使用。
  - `remap_segments_for_ranges(segments, ranges) -> list[dict]`：将多段源字幕裁切并按累计拼接时长平移到从 `0ms` 开始的连续新时间轴（统一供硬烧 ASS、软 SRT、文案生成使用）。
- 新增 `video_workbench/core/clip_longform.py`（B + C 编排层）：
  - 负责 **全片分块分章（Stage B1）**、**跨块边界归并（Stage B2）**、**章内高光抽取（Stage B3）**、**章内三档去水重组（Stage C1）**、**自定义主题全片聚合（Stage C2）**。
- 新增提示词（放 `video_workbench/resources/prompts/`，非 `.txt` 字节锁集合，使用 `.md`）：
  - `clip_chapters.md`（分块语义分章 + 跨块续接标记）
  - `clip_compact.md`（章内三档去水：只标记待剔除区间或保留主干，附 `light/standard/aggressive` 明确口径）
  - `clip_topic_compile.md`（自定义主题跨分块检索 + 精选拼接）

### 3.1 双模式路由与全片分章（Stage B1 + B2）

1. **模式判定**：
   - `mode == "single"`：走既有 [clipper.py](file:///c:/Users/b1596/Desktop/videoworkbench（dsh）/repo/video_workbench/core/clipper.py) 轻量单次模式，但改为接收 `ClipConfig` 全部参数 + 真实 `heat_buckets`；若字幕 ≤ 600 行则全量送入，> 600 行时提示用户可切换分块模式。
   - `mode == "chunked"`（或 `auto` 且「总时长 > 20 分钟 或 字幕 > 600 行」）：走 `clip_longform.analyze_chapters`。
2. **时间滑窗分块（彻底消灭隔行抽样）**：
   - 按 `chunk_minutes`（默认 15 分钟）切块，前后相邻块带 `chunk_overlap_seconds`（默认 90 秒）重叠区；块内**保留 100% 完整字幕句子**（再按单块字符安全上限如 18,000 字符自适应拆细分块，防止极高语速爆上下文）。
   - 若项目已有最新内容总结，注入 `format_summary_context()` 作为全片主旨参考（#5）。
3. **分块语义分章（Map）**：
   - 并发（受控并发度 2–3，复用项目 LLM 并发限流器）向 LLM 请求每个时间块的局部话题切分。
   - 要求每条局部章节输出：`start_hint_ms`, `end_hint_ms`, `title`, `thesis`（核心论点 1–2 句）, `tags`, `continues_from_prev: bool`, `continues_to_next: bool`, `score`。
4. **跨块边界归并（Reduce，防话题撕裂）**：
   - 先做**规则预合并**：相邻两块在重叠区内，若前块末章标记 `continues_to_next=true` 或后块首章标记 `continues_from_prev=true`（或两者在重叠区有时间重叠且主旨一致），进入合并候选。
   - 再做一次**轻量 Reduce LLM 归并**（只喂全部局部章节的标题/论点/起止时间，token 极小，约 1–3k）：合并跨块被撕裂的同一议题、消解重叠边界、润色全局一致的章节标题与总分、输出最终无缝（或允许跳过片头/片尾纯静音的）全片 `segment` 列表。
   - 每章走 `trim_silence` + `snap_window` 吸附到句边界（**不设 480s 硬截尾**），入库落盘。
   - **降级兜底**：任意分块失败重试 1 次；仍失败时该块退回等长章节兜底并标 `origin="rule"`，不整批报错作废。

### 3.2 章内去水重组（Stage C1）

用户点击单章「去水重组」（或一键全片分析时勾选自动去水）：
- **输入**：该章完整字幕（含每句序号与 `[start-end]` 时间码；超长章如 > 25 分钟按 15 分钟自动子分块处理）、去水档位 `level`（`light` / `standard` / `aggressive`）、弹幕热度点位。
- **三档提示词语义锁定（#6）**：
  - `light`（默认）：**只删**明显长时间冷场/设备调试/纯念感谢/与本章主旨完全无关的弹幕闲聊插叙；保留正常思考停顿、举例铺垫与过渡句，优先口播自然流畅。
  - `standard`：在 `light` 基础上，进一步剔除明显重复啰嗦、绕圈子铺垫与低信息量口水段。
  - `aggressive`：只保留核心论点、关键论据/案例与结论收束，最大化信息密度。
- **让模型报「切除区间」而非重写全章**：
  - 要求模型返回 `drop_ranges: [{"start_ms", "end_ms", "category", "reason"}]`（删除理由如「念感谢/回弹幕」「重复铺垫」「设备调试」），代码做集合补集 `original_range \ drop_ranges` 得到 `keep_ranges`。
  - **工程优势**：即使模型漏报或少报，默认是“保守保留”不会把核心结论误删没；同时天然拿到每段被删“水段”的标签和原因，直接展示在前端子段清单里让用户一眼审片！
- **确定性护栏（`clip_ranges.snap_ranges`）**：
  - 逐段去静音 + 吸附到句边界（±`snap_tolerance_ms`）；
  - 被删空隙 `< compact_min_cut_gap_seconds`（默认 4s）→ 放弃切除、合并前后段；
  - 保留子段 `< compact_min_keep_seconds`（默认 15s）→ 按邻近度并回原段或丢弃（防止 3 秒碎块鬼畜）；
  - 保留段数 `> compact_max_ranges`（默认 10）→ 迭代合并最短空隙直至达标；
  - 首次去水前将原始整章写入 `notes.original_ranges`，同时将 `dropped_segments`（含起止与原因）写入 `notes.dropped_ranges` 供 UI 渲染灰条和一键恢复。

### 3.3 章内挑高光（Stage B3）

- 针对单个 `segment`（或一键全片遍历全部 `segment`），仅喂入**该章有效保留区间内**的字幕 + 该章 `title/thesis` 背景 + 本章弹幕热度桶，抽取 1–4 条 `highlight`（15–90s，遵守 `ClipConfig.highlight_min/max_seconds`）。
- 产出的 `highlight` 自动写入 `parent_id = chapter.id`，挂靠在章节树下方。
- 视觉精析按 #8 规则：仅对 `highlight` 与 `effective_ms <= 180_000` 的短 `segment` 默认触发；长 `segment` 默认跳过，提供独立 RPC `clip.refine` 支持对任意单条手动触发（多段时按每子段均匀取 1 帧、总上限 6 帧）。

### 3.4 自定义主题全片聚合（Stage C2，#7）

- 独立弹窗输入 `topic`（必填，如「所有关于商业定价权的讨论」）+ 可选 `max_duration_sec`（目标成片上限，默认 600s）+ 可选勾选范围（全片 / 指定若干章节）。
- **两步检索拼接**：
  1. 若已有章节树，先用章节摘要做粗召回筛出相关章节（无章节树则扫描全片分块）；
  2. 对召回分块逐块抽取与 `topic` 强相关的片段（带相关性评分 `relevance` 与摘录理由）；
  3. 强制按原视频时间升序（#9）排序、合并重叠与过近区间（`< 4s` 合并）、过 `snap_ranges` 句边界吸附与最小保留校验（若超目标时长按 `relevance` 剪枝低相关段）；
  4. 追加插入一条新 `segment`（`origin="topic_compile"`，`notes.topic = topic`），**零覆盖既有章节与高光**。

---

## 4. 多段导出、NLE 交付与下游一致性改造

### 4.1 FFmpeg 多段精确导出管线（`core/exporter.py` + `app/service.py`）

单段候选（`len(ranges) == 1`）完全保留现有一条龙单进程 FFmpeg 命令（`fast` / `precise` 零退化）。
多段候选（`len(ranges) > 1`）执行确定性三步管线：

1. **前置门禁（#10）**：`_clip_export_plan` 检测到 `len(ranges) > 1` 且 `mode == "fast"` 时直接报 `WBError("VALIDATION", "多段拼接导出仅支持精确重编码模式")`（前端同步置灰 `fast`）。
2. **多段字幕重映射**：
   - 使用 `clip_ranges.remap_segments_for_ranges(transcript_segments, ranges)` 生成拼接后的连续字幕时间轴（考虑 `seam_crossfade_ms` 导致的累计时间偏移量：第 $k$ 段起点偏移 $= \sum_{j=0}^{k-1} L_j - k \cdot \Delta_{\text{fade}}$，确保长多段到第 10 段时字幕仍精确到帧级不漂移！）。
   - 硬字幕调用扩展后的 `_clip_style_ass(..., ranges=ranges, crossfade_ms=seam_ms)` 输出带 `ranges_hash` 的 `.ass`；软字幕同理输出重映射 `.srt`。
3. **FFmpeg 渲染与接缝处理（高稳定性方案）**：
   - **Step A（逐子段裁切与画面规范化）**：复用现有 `exporter.build_args` 的 `reframe`（含 `center / blur / follow` 及子段专属 `focus` 轨迹切分）将每个子段输出为统一分辨率/帧率/像素格式/音频采样率（48kHz stereo PCM/AAC）的临时中间片段（**此步不烧字幕、不混 BGM**，避免竖屏动态追踪表达式跨段重构）。
   - **Step B（拼接 + 50ms 音频微交叉淡化 + 统一硬字幕 + 全局 BGM 闪避）**：
     - 视频轨：若纯硬切且 `seam_crossfade_ms` 仅作用于音频，或用轻微视频同步修剪（`trim` 掉首尾 `seam_crossfade_ms/2` 与音频 `acrossfade=d=0.05:c1=tri:c2=tri` 对齐，保证每段音画严格同步、零渐进漂移！）；
     - 字幕轨：在拼接完成后的总视频流上统一挂 `ass=` 硬烧重映射字幕（或软挂 `.srt`）；
     - 音频轨：在拼接完成后的总人声流上统一走现有 `audio_mix.build_audio_graph` 做全局 BGM 混合、人声闪避（sidechaincompress）与成片首尾淡入淡出。
   - 临时目录放 `cache_root/tmp/<job_id>/`，任务结束（含取消/失败）自动清理。
4. **导出幂等签名升级**：`_export_signature` 追加 `ranges_hash` 与 `seam_crossfade_ms`，避免修改子段后批量导出被误跳过。

### 4.2 NLE 非编交付展平（`core/nle.py` & `app/service.py`）

- `_clip_deliver_job` 构造传给 `nle` 的 `clips` 列表时，将每条候选按其 `ranges` 展平：
  - 单段候选 → 1 个 clip；
  - 多段候选（如 4 段去水章节）→ 按顺序展平为 4 个 clip，并把子段标题标记为 `"{chapter.title} ({idx}/{total})"`；
  - 复用 `nle.py` 现成的 `jianying_document` / `fcpxml_document` / `premiere_xml_document` / `otio_document` 和 `remap_subtitles_for_clips`，自动生成多刀可微调轨道与完整对齐字幕。

### 4.3 下游一致性补齐（`service.py`）

- `_candidate_segments(candidate)`：改为只收集与 `candidate["ranges"]` 任意子段有交集的字幕句，**自动跳过被删水段** → `clip.copy`（文案生成）天然只读保留内容。
- `clip_cover_frames`：多段候选的抽帧时间点按有效时长均匀分布在 `ranges` 内（绝不抽到被删的闲聊/黑屏水段里）。
- `clip_refine.refine_candidates`：新增 `ranges` 支持，多段抽帧按「每子段居中 1 帧，超过 6 段则均匀挑 6 段」抽样，窗口字幕文本同样跳过水段。

---

## 5. 全量 RPC & IPC 契约增量表

所有新增/变更方法严格同步至 `video_workbench/app/service.py`、`video_workbench/app/rpc.py` 与 `desktop/shared/ipc-contract.ts`（零隐藏无类型通道）：

| RPC 方法 | 类型 | 关键入参 | 返回摘要 | 职责说明 |
|---|---|---|---|---|
| `clip.analyze` | 扩展 | `project_id`, `mode?: "auto"\|"single"\|"chunked"`, `stage?: "chapters"\|"full"`, `kinds?`, `count?`, `compact?: boolean`, `compact_level?: "light"\|"standard"\|"aggressive"`, `refine?: boolean\|null`, `require_summary?: boolean` | `{ job }` | 兼容旧调用；`stage="chapters"` 仅全片分章缓存，`stage="full"` 一键全片（分章+可选去水+章内高光） |
| `clip.compact` | **新增** | `candidate_id`, `level?: "light"\|"standard"\|"aggressive"`, `min_keep_ms?`, `min_cut_gap_ms?` | `{ job }` | 单章按需触发 AI 去水重组，只原地更新该章 `ranges` 与 `notes` |
| `clip.compact.restore` | **新增** | `candidate_id` | `{ candidate }` | 同步一键还原该章到 `notes.original_ranges`（清除去水拆分，不消耗 LLM） |
| `clip.highlights` | **新增** | `candidate_id`, `count?: number`, `refine?: boolean\|null` | `{ job }` | 针对单个 `segment` 章节按需抽取/重抽其下 `highlight`（写入 `parent_id`） |
| `clip.topic.compile` | **新增** | `project_id`, `topic: string`, `max_duration_sec?: number`, `chapter_ids?: string[]` | `{ job }` | 独立增量「按主题全片聚合」（#7），追加新多段 `segment`（`origin="topic_compile"`） |
| `clip.refine` | **新增** | `candidate_id` | `{ job }` | 对单条候选（含长多段 `segment`）手动触发视觉精析（#8） |
| `clip.update` | 扩展 | 原参数 + `ranges?: ClipRange[]`, `parent_id?: string\|null` | `{ candidate }` | 支持更新多段子区间（后端自动校验升序不重叠并同步外包络 `start_ms/end_ms`） |
| `clip.candidates` | 扩展 | `id` | 原载荷 + 每条候选含 `parent_id`, `ranges`, `effective_ms`, `is_multi_range`, `compacted` + 顶层 `danmaku_buckets_count`, `recommended_mode` | 供前端直接渲染章节树、多段高亮条与模式默认推荐 |

事件复用既有 `clip.updated`（payload 新增 `reason: "chapters" | "compact" | "highlights" | "topic_compile" | "refine" | "restore"`）与既有 `job.*` 推送，**不新增多余事件名**。

---

## 6. 前端架构与交互设计（`desktop/src/**`）

严守 [decisions-sublate-parity.md](./decisions-sublate-parity.md) 与 `DESIGN.md` 约束：不新增顶栏 Tab、守住 `1100×720` 最小窗口布局、生产层禁止 `backdrop-filter`、颜色零硬编码。

### 6.1 切片台主布局与控制入口（`ClipPage.tsx` + 新增子组件）

1. **顶栏工具条收敛**（保持 1100×720 不换行溢出）：
   - 主按钮「AI 分析」改为打开紧凑「分析配置弹层 / Popover」（或默认快捷直跑 + 下拉）：
     - 模式切换：`自动（推荐：分块/单次）` / `长片分块` / `轻量单次`
     - 执行范围：`仅全片分章（省时省钱）` / `一键全片（分章 + 高光）`（可选勾选「自动轻度去水」）
   - 次级入口增加「按主题聚合」按钮（弹窗输入主题 + 目标时长 + 可选限定章节）。
2. **左侧候选列表升级为「章节树分组视图」**（新增 `desktop/src/pages/clip/ChapterTreeList.tsx`）：
   - 顶级显示所有 `segment`（观点章节）及无父级的独立 `highlight` / `topic_compile` 专题片；
   - 每个 `segment` 卡片显示：标题、有效时长（若已去水则显示 `17:20 ← 原 24:10，已省 28%`）、子段数徽章（如 `4 段`）、来源徽章（`AI`/`主题聚合`/`规则`）、锁定态；
   - 卡片悬停/展开工具栏提供单章快捷操作：**「去水（轻/标/激）」**、**「还原整章」**（已去水时显示）、**「挑高光」**、**「手动视觉精析」**；
   - 挂靠在 `parent_id == chapter.id` 下的 `highlight` 缩进折叠展示在对应章节下方，点击即切入编辑。

### 6.2 多段编辑双联动（`TimelinePanel.tsx` + 新增 `SubRangesPanel.tsx`）

采用 #11 拍板的 **「多段画布绘制 + 点选单激活段复用现有拖柄」** 架构：

1. **Canvas 时间轴扩展**（`TimelinePanel.tsx` + `src/timeline/multi-range.ts` 纯函数）：
   - 新增 props：`ranges?: ClipRange[]`、`droppedRanges?: DroppedRange[]`、`activeRangeIndex?: number`、`onSelectRange?: (index: number) => void`、`onRangesChange?: (ranges: ClipRange[]) => void`。
   - 画布 `RANGE_TOP` 轨道绘制：
     - 所有保留子段画为高亮色块（激活段用主强调色 + 左右拖柄，非激活段用柔和强调色）；
     - 被删水段（`notes.dropped_ranges` 或段间空隙）画为低透明度灰斜纹，悬停 tooltip 显示删除原因；
   - 交互：
     - 点击任一非激活子段 → 切换 `activeRangeIndex`，现有单对入出点拖柄无缝附着到该子段，支持拖动微调与磁吸句边界；
     - 播放头落在当前激活段内部时，支持快捷键/工具栏按钮 **「此处切开（Split）」**（按播放头切成两段，可紧接着删掉其中半段）与 **「删除当前子段」**；
     - 所有多段变更接入 `history/clip-command.ts`（扩展快照记录 `ranges`），支持完整 `Ctrl+Z / Ctrl+Y` 撤销重做。
2. **紧凑子片段清单（`SubRangesPanel.tsx`）**：
   - 当选中多段候选（或已去水章节）时在编辑器区域展示：按时间序交错列出「保留段」与「已剔除水段（灰显 + AI 理由）」；
   - 支持点击跳转播放、单键把某个已剔除水段「勾选恢复」（自动与邻段合并）、单键「剔除某保留段」、顶部「一键还原未去水」。

### 6.3 播放器无缝跳播（`VideoPlayer.tsx` + `video-player-logic.ts`）

- 新增 props：`segmentRanges?: VideoSegmentRange[]`、`playbackMode?: "compacted" | "original"`。
- 试看去水版时：
  - 使用 `requestAnimationFrame` 监听 `video.currentTime`（精度 ~16ms，避免 `timeupdate` 250ms 漂移导致多听半秒水段）；
  - 当 `currentMs >= activeSubRange.endMs - 20` 时：若有下一段则立即 `video.currentTime = nextSubRange.startMs / 1000` 并保持播放；若为最后一段则停播；
  - 播放器控制栏显示「去水有效进度」（如 `03:12 / 17:20 · 第 2/4 段`）及 **「去水版 / 原章」** 试看切换开关；
  - 检测到大文件（> 30 分钟）且尚未生成 720p 预览代理时，在播放器角标提示「生成预览代理可显著降低多段跳播卡顿」（一键调用既有 `media.proxy.build`）。

---

## 7. 纵向分批实施蓝图与验收门禁（严格防膨胀）

严格遵守仓库「单批窄域 + RPC 消费清零锁 + 独立审查 + 真业务闭环验收 + 用户确认后 commit」铁律，拆为 **5 个可独立交付与回归的纵向批次**：

| 批次 | 主题与目标 | 核心改动文件 | 必过验收门禁（业务闭环） |
|---|---|---|---|
| **Batch 1** | **数据底座 + 既有两个断层清零** | `infra/db.py`（v8→v9）、`infra/repo.py`、`config.py`、`core/danmaku.py`、`core/clip_ranges.py`、`core/clipper.py`、`app/service.py`（接通 `danmaku` 桶与 `ClipConfig`）、`tests/wb/test_clip_ranges_and_schema.py` | ① 旧 v8 库自动备份升级 v9 且老数据 `ranges` 正常回退；② `clip.analyze` 实测消费 `ClipConfig` 时长/容差与本地 XML 弹幕 5 秒桶产生非零 `heat_bonus`；③ 全量 `pytest tests/wb` 既有切片测试零回归 + `ruff` 过关 |
| **Batch 2** | **方案 B：全量分块分章 + 章内高光 + 两步解耦后端** | `core/clip_longform.py`（B1/B2/B3）、`resources/prompts/clip_chapters.md`、`app/service.py`、`app/rpc.py`、`tests/wb/test_clip_longform_chapters.py` | ① 模拟 2 小时 / 2400 句字幕，验证零隔行丢句、跨块话题成功归并、产出超过 8 分钟的完整 `segment` 不被硬截断；② `clip.highlights` 正确写入 `parent_id`；③ 重跑全片/单章时 `locked` 与 `manual` 100% 留存 |
| **Batch 3** | **方案 C：三档去水 + 主题聚合 + 手动精析后端** | `core/clip_longform.py`（C1/C2）、`resources/prompts/clip_compact.md`、`clip_topic_compile.md`、`core/clip_refine.py`、`app/service.py`、`tests/wb/test_clip_compact_and_topic.py` | ① `light/standard/aggressive` 三档产出合法有序 `ranges`，验证最小保留 15s / 最小切除间隔 4s 护栏生效；② `clip.compact.restore` 无损还原整章；③ `clip.topic.compile` 追加新 `segment` 且零影响既有章节；④ 长 `segment` 默认跳精析、单条 `clip.refine` 正常执行 |
| **Batch 4** | **多段 FFmpeg 导出 + NLE 展平 + 下游一致性** | `core/exporter.py`、`core/nle.py`、`app/service.py`（`_clip_export_plan`/`_clip_export_job`/`_clip_style_ass`/`_clip_deliver_job`/`_candidate_segments`/`clip_cover_frames`）、`tests/wb/test_clip_multirange_export.py` | ① 真实 FFmpeg 跑通 3 段拼接精确导出（含硬烧重映射 ASS 字幕 + 50ms 音频微淡化 + BGM + 竖屏 `follow`），ffprobe 验证成片时长 ≈ 有效总时长误差 ≤ 200ms 且无报错；② 多段传 `fast` 被正确拒绝；③ 修改子段后 `_export_signature` 变化不误跳过；④ 剪映/FCPXML/Premiere/OTIO 均正确展平子段与对齐字幕；⑤ `clip.copy` 确认不含被删水段文本 |
| **Batch 5** | **前端全栈联调（章节树 + 多段时间轴/清单 + 跳播 + 设置项）** | `desktop/shared/ipc-contract.ts`、`desktop/src/pages/ClipPage.tsx`、`pages/clip/{clip-logic.ts,ChapterTreeList.tsx,SubRangesPanel.tsx}`、`panels/TimelinePanel.tsx`、`timeline/multi-range.ts`、`components/{VideoPlayer.tsx,video-player-logic.ts}`、`history/clip-command.ts`、`pages/SettingsPage.tsx`、`i18n/*` | ① **RPC 消费清零锁**：全部 8 条新增/扩展 `clip.*` RPC 在 `desktop/src/**` 调用点 > 0 且无空壳参数；② 真窗业务闭环 E2E：分章 → 单章去水 → 时间轴点选激活段拖边界 + 播放头切开 + `Ctrl+Z` 撤销 → 跳播试看 → 还原整章 → 主题聚合 → 多段导出（确认 `fast` 置灰）；③ `1100×720` 与 `1280×800` 双分辨率视觉与去 AI 味核查；④ TypeScript 类型检查 + 全量单进程 `pytest tests/wb` 绿灯 |

---

## 8. 风险清单与对冲措施

1. **超长录播单块/多块 LLM 耗时与成本**：
   - 对冲：分块并发度限 2–3；阶段 B1 分章结果立即落盘缓存，后续去水/高光/主题聚合全部基于缓存按需触发；任意步骤支持 `ctx.should_cancel()` 中断。
2. **多段拼接音画渐进漂移**：
   - 对冲：音频 `acrossfade` 缩短的时长（每接缝 `50ms`）必须由视频接缝同步修剪对应帧时长，且字幕重映射公式同步减去累计交叉淡化量，Batch 4 用真实 3 段音画测试文件实测总时长与末段字幕时间戳对齐误差。
3. **`TimelinePanel.tsx` 文件体积控制**：
   - 对冲：`TimelinePanel.tsx` 已有 1487 行，严禁继续往里堆业务算法；所有多段命中检测、切开/合并/约束纯数学逻辑抽进 `desktop/src/timeline/multi-range.ts`，清单 UI 抽进 `SubRangesPanel.tsx`，遵守仓库防膨胀契约。
4. **打包冻结态提示词清单**：
   - 对冲：新增的 3 个 `.md` 提示词放 `video_workbench/resources/prompts/`，核查 `video_workbench.spec` 与 `scripts/build_wb.py` 确保 `resources/prompts/*.md` 随打包一并收入（不触碰 6 个字节锁定 `.txt`）。
