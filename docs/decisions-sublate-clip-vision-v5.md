# Sublate 切片 HUD 序号、合并大章、B 站十章规范与视觉精析 v2 · 决策记录

> 状态：**已全部确认封板（Q1 – Q5）**
> 拷打强度：常规/细问（一轮收口）
> 日期：2026-12-25
> 基线提交：`repo` 主仓库 `main` 分支 `9cbd06ec`
> 关联既有决策：[decisions-sublate-polish-hud.md](./decisions-sublate-polish-hud.md)、[decisions-clip-longform-bc.md](./decisions-clip-longform-bc.md)、[decisions-task-modes-v2.md](./decisions-task-modes-v2.md)、[decisions-sublate-bugfix-v4.md](./decisions-sublate-bugfix-v4.md)

---

## 一、已确认决策总表（Q1 – Q5）

| 编号 | 对应问题 | 确认结论 | 理由与实施要点 |
|---|---|---|---|
| **Q1（#1）** | 切片导出带子小节的大章时，HUD 首卡跳过 `01` 直接从 `02` 起跳 | **选 A：有子小节时只出子小节卡（`prefer_children=True`），无子小节时才出大章自身（`01`）** | 原实现在 `_clip_hud_events` 传 `prefer_children=False`，把 `[父大章, *子小节]` 同传给 HUD；因首小节与父大章同在 `00:00`，父大章 `01` 被夹紧为 0ms 吞掉，首卡跳 `02`。改为与 `clip.chapters.text` 一致的 `prefer_children=True` 后，HUD 序号 `01..0N` 与 B 站空降简介 100% 对齐，杜绝同秒吞卡。 |
| **Q2（#2）** | B 站视频章节上限 10 个（`≤ 10`） | **选 A：AI 分章源头约束 + 导出/空降红标告警 + 一键合并相邻短章至 ≤10 章** | ① 分章 Prompt（`clip_chapters.md` / `clip_candidates.md`）与 `clip_longform.py` 明确引导默认控制在 ≤10 章；<br>② `chapters_export.py` 新增 `BILIBILI_CHAPTER_MAX_COUNT = 10` 及 `over_limit_count` 校验；<br>③ 前端 `ClipChapterTextCard` 超限时显式告警，并提供「一键合并相邻短章至 ≤10 章」动作（落库或收敛后与 HUD 保持同源），绝不静默丢弃第 11 章以后内容。 |
| **Q3（#3）** | 「新建采集」选中处理模式后主按钮仍显示「开始下载」 | **选 B：按是否选中处理模式动态切换为「下载并处理 / 导入并处理」** | 未选处理模式（`steps.length === 0`）保持「开始下载 / 导入素材库」；选中处理模式后，链接采集主按钮切为「**下载并处理**」、本地导入切为「**导入并处理**」，Dock 面板 `CaptureSourcesPanel`、结果提示文案及提交成功反馈（「已提交任务（下载 + `<模式名>`）…」）同步对齐，双语（`zh-CN` / `en-US`）完整覆盖。 |
| **Q4（#5）** | 合并大章后，当前大章的章节空降信息只剩第一段被合并大章 | **选 1A + 2B + 4 处根因全修** | ① **1A（章节树改库合并 `clip.chapter.merge`）**：合并带子小节的大章时展平子小节直接挂到新大章下，严格保持 2 级树（`大章 → 小节`），不再造出 3 级树导致 `_clip_children` 丢孙节点；同时合并保留被合并大章原有的有效去水 `ranges`，不硬拉平 `[min, max]` 吞回水段；<br>② **2B（临时「已勾选合并」空降/导出）**：当勾选含子小节的大章做临时合并空降或合片导出时，自动展开其子小节（按成片时间轴重映射；若超 10 章联动 Q2 规则）；<br>③ **修前端选区竞态**：`ClipPage.tsx` 合并后等待 `reload()` 返回新列表再同步选中 `newId`，避免旧 `candidates` 回退到 `candidates[0]` 被 `useEffect` 锁死；<br>④ **修空降刷新与字段笔误**：`ClipChapterTextCard` 监听 `clip.updated`（或刷新版本）自动重载；修 `service.py` `clip_chapters_text` 返回 `candidate_ids` 把 `cid` 误写成 `candidate["id"]` 的笔误。 |
| **Q5（#4）** | 「视觉精析」收益极低、下游断链且标题 20 字与 B 站 16 字冲突 | **选 1A + 2A：重构为「视觉精析 v2（方向 1 + 2 + 3 轻量门控）」** | ① **方向 2（整片级版式与遮挡感知，1A）**：整片抽 2–3 帧跑一次并缓存至项目元数据，识别固定水印/广告/窗栏/原生字幕/人像位置，输出推荐 HUD 位置与字幕安全底距；用户未手动指定时自动应用，手动改过永远以手动为准；<br>② **方向 3（本地帧差/清晰度轻量门控）**：先本地 0 成本算帧差与清晰度，无画面变化的纯固定口播段跳过 VLM 内容复核并落盘状态标记，有切屏/PPT/文档变化时精准抽清晰稳定帧；<br>③ **方向 1（动作型输出与消费闭环，2A）**：输出 `best_cover_ms` 直接接入 `clip.cover` 与缩略图首选（不覆写用户手选）；提取画面实体写入 `notes.visual_terms / notes.visual_summary`，在切片台右侧检查器显式展示并喂给切片文案与空降副标题兜底（解除 `notes.thesis` 遮蔽）；**默认不改写已合规（≤16 字）标题**，仅标题为空或超 16 字时修正且严锁 ≤16 字；落盘 `notes.refined` / `refine_status` 徽标并清理 `cache_root/tmp/<job_id>/refine` 临时目录。 |

---

## 二、分批施工与验收路线

每批独立实现、独立代码审查、真实业务闭环验收，**经用户确认后再带显式 pathspec 提交本地 Git**：

1. **Batch 1 — 缺陷收敛与文案对齐（#1 + #5 + #3）**
   - 范围：`_clip_hud_events` `prefer_children=True`、`_clip_chapter_source_rows` 2B 子小节展开、`clip_chapter_merge` 1A 展平 + 保留去水 `ranges`、`clip_chapters_text` `candidate_ids` 修复、`ClipPage.tsx` 选区竞态修复、`ClipChapterTextCard.tsx` 刷新订阅、`CapturePage.tsx` / `CaptureSourcesPanel.tsx` / `zh-CN.ts` / `en-US.ts` 动态按钮与提示文案。
   - 闭环验收：单大章含子小节导出真渲染 HUD 帧确认首卡为 `01`；双带子小节大章合并后选中态留在新大章、空降简介与 HUD 完整显示全部子小节且保留去水区间；勾选模式后新建采集页与 Dock 按钮/提示动态切换并通过双语校验。
2. **Batch 2 — B 站 ≤10 章全链路规范（#2）**
   - 范围：`chapters_export.py` 新增 `BILIBILI_CHAPTER_MAX_COUNT = 10` 与超限统计、`clip_longform.py` / 分章 Prompt 上限引导、新增「一键合并相邻短章至 ≤10 章」后端 RPC（同步 `rpc_baseline.txt` 与 `ipc-contract.ts`）与前端 `ClipChapterTextCard` 红标告警+一键按钮。
   - 闭环验收：>10 章夹具触发告警 → 点击一键收敛 → 真实落库章节树缩至 ≤10 章 → 空降简介与 HUD 事件同步刷新为 ≤10 章且无静默截断丢章。
3. **Batch 3 — 视觉精析 v2（#4：方向 1 + 2 + 3 轻量门控）**
   - 范围：整片级版式与遮挡感知（项目元数据缓存 + HUD/字幕默认避让接入）、本地帧差/清晰度预筛与清晰帧抽取、`clip_refine.py` 动作型输出（`best_cover_ms`、`visual_terms`、`visual_summary`、≤16 字标题保护、临时目录清理）、`cover.py` / `copywriter.py` / 切片台右侧检查器与高光精析入口闭环。
   - 闭环验收：真实视频跑整片版式检测 + 切片精析（覆盖纯口播本地跳过与切屏提取两类场景）→ 验证 `best_cover_ms` 被封面消费、`visual_terms` 在检查器与文案可见、标题不超 16 字、临时目录清零。

---

## 三、施工硬红线（沿用 `AGENTS.md` + `DESIGN.md`）

- 严禁修改 `bili_scribe/**` 与 6 份字节锁定 `resources/prompts/*.txt`。
- 若新增/变更 RPC，必须同笔更新 `tests/wb/rpc_baseline.txt` 与 `desktop/shared/ipc-contract.ts`。
- 前端严守 `DESIGN.md`：纯 `tokens.css` 语义变量零硬编码色、三套皮肤（`studio / ark / exhibition`）、最小 12px、双语零裸英文/中文。
- 单机同时仅允许 1 个 `pytest` 进程；UI 测试截图一律写 `tmp_path`；禁止无实测闭环交差。
