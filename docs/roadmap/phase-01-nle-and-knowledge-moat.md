# Phase 1：核心护城河加固（NLE 工程交接排雷 + 知识出口闭环 + YouTube 同等待遇）

- 所属阶段：Phase 1 / 5（阻塞 `v1.0.0` 首发）
- 上游总览：[00-overview.md](00-overview.md)
- 前置依赖：Electron 新壳（M0–M7）核心工作区迁移完成并达到自用满意状态

---

## 1. 阶段定位与背景

为什么在 Electron 新壳做完后第一件事做 Phase 1，而不是直接打包或发版？

根据 [竞品深度调研](../research/2026-12-01-videoworkbench-competitors.md) 的一线结论，VideoWorkbench 对外竞争真正能打穿市场的只有两个差异化组合拳：
1. **AI 粗剪 → 专业 NLE 无损交接**（对标海外付费工具 `Eddie AI` / `Gling.ai`，避开与 `AutoClip` 卷花字模板）；
2. **长视频深度知识提炼**（对标 `BiliNote` / `BibiGPT`，把一次本地 ASR 的副产品变成可长期沉淀的图文笔记）。

但本仓当前在这两处各有一个明显短板：**`video_workbench/core/nle.py` 依赖剪映 5.9.0 明文草稿骨架且缺 Premiere/FCP 通道**（大陆版剪映 6.0+ 已加密草稿，直接分发会引爆差评），同时 **缺少把 `frames.py` 关键帧与 `summarizer.py` 总结结合输出的图文笔记导出**。Phase 1 先把核心价值做扎实，再谈安装器和推广。

---

## 2. 前置条件与进入门槛

- Electron 新壳 7 阶段主链路（采集、素材库、字幕、总结、切片、合并、发布）已全部可端到端跑通。
- 工作区无未确认/未存档的 M0–M7 残留改动（`git status` 干净）。

---

## 3. 本阶段核心交付范围（Concrete Deliverables）

### 3.1 大陆剪映 6.x+ 真机实测与版本边界定案
- **涉及模块**：`video_workbench/core/nle.py`（`JIANYING_TEMPLATE_DIR`、`CHANNELS`、导出提示文案）、`video_workbench/resources/export_templates/jianying/`、前端切片交付面板。
- **目标动作**：
  - 在装有大陆最新版剪映（6.x+ / 7.x+ / 10.x+）及国际版 CapCut 的机器上，实测 `nle.py` 当前基于 5.9.0 剥离模板生成的 `draft_content.json` + `draft_meta_info.json` 能否被识别、打开及二次修改。
  - 若确认新版剪映拒读或静默丢轨：在 UI 交付页与文档中显式标明支持边界（`剪映 5.9.x` / `CapCut 国际版`），并将 **达芬奇 OTIO / XML / 降级包** 设为推荐默认通道，避免用户误以为功能损坏。

### 3.2 扩展专业 NLE 交付通道（`FCPXML` + `Premiere XML`）
- **涉及模块**：`video_workbench/core/nle.py`（扩展 `CHANNELS` 与 `CHANNEL_LABELS`，新增格式生成函数与校验）、对应 `tests/wb/` 单测。
- **目标动作**：
  - 在现有 `jianying` / `otio` / `bundle` 基础上，新增 **`fcpxml`**（Final Cut Pro / DaVinci Resolve 原生免插件识别）与 **`premiere_xml`**（Adobe Premiere Pro XMEML）。
  - 保持既有原则：不拷贝源视频母版（指向本地绝对路径/URL），对齐剪辑出入点与关联字幕/SRT 轨，明确提示非无损字幕样式需在目标 NLE 内统一样式。

### 3.3 知识出口闭环：带关键帧截图的 Markdown / Obsidian 笔记包
- **涉及模块**：`video_workbench/core/frames.py`、`video_workbench/core/summarizer.py`、`video_workbench/app/service.py`（新增导出 RPC）、总结台导出按钮。
- **目标动作**：
  - 支持将已生成的总结版本一键导出为「自包含 Markdown 文件夹 / `.zip`」：内含 `.md` 正文、YAML Frontmatter（原视频链接、UP主/作者、时长、生成模型、导出日期）、章节时间戳锚点，以及按章节/要点自动抽取落盘在 `assets/` 子目录下的关键帧截图（Markdown 内使用相对路径引用）。
  - 兼容 Obsidian / Notion / Typora 直接拖入或打开即渲染。

### 3.4 YouTube / 播客长视频一等公民体验核验
- **涉及模块**：`video_workbench/core/resolver.py`、`video_workbench/core/downloader.py`、`video_workbench/core/subtitles.py`。
- **目标动作**：
  - 逐项核验 YouTube 长视频（1–3 小时）、多语种官方字幕/自动字幕抓取、章节（Chapters）提取、代理环境变量透传及常见风控/年龄/格式回退错误提示，使非 B 站来源的视频在全链路中与 B 站享有同等顺滑度。

---

## 4. 与既有决策的冲突点（必须显式拍板）

1. **`README-VideoWorkbench.md` 原边界扩展**：原边界写“剪映草稿只保证能打开、时间轴对”；现必须正视大陆剪映 6.0+ 加密事实，修订为「剪映通道明确标注适用版本或主推 CapCut/OTIO/FCPXML/Premiere XML」。
2. **NLE 导出范围扩展**：原 `nle.py` 仅支持 `jianying` / `otio` / `bundle` 三通道，本阶段需把 `fcpxml` / `premiere_xml` 纳入正式支持列表并保持 `service.py` 向后兼容。

---

## 5. 新对话必聊的 `grill` 决策问题清单

开启新对话后，先逐条确认以下问题再动手设计：

1. **剪映通道去留**：实测如果大陆新版剪映（6.x+）无法打开 `nle.py` 生成的草稿，是选择「降级提示保留 + 重点推 CapCut/OTIO」，还是投入研发精力研究兼容新格式（如 `draft_info.json`，注意逆向/法律与维护成本）？
2. **NLE 新增通道优先级**：`FCPXML` 与 `Premiere XML` 是否两个都在 Phase 1 上线，还是先上通用性更高的 `FCPXML`（达芬奇和 FCP 通吃）？NLE 导出是否需要同步带入切片选段对应的外挂/内嵌字幕轨？
3. **Obsidian / Markdown 截图策略**：关键帧截图是按「大模型总结输出的章节时间戳」抽帧，还是复用 `frames.py` 已有的场景变化/视觉精析抽帧？单条 2 小时视频默认控制多少张图以防笔记臃肿？
4. **YouTube 字幕与下载体验**：对于自带高质量英文/双语 CC 字幕的 YouTube 视频，是否默认优先复用官方字幕跳过本地 Whisper 转录（大幅提速），还是给用户显式切换开关？
5. **非目标隔离**：是否确认本阶段绝对不碰「自动下载 BGM 曲库 / 花字动态特效模板」？

---

## 6. 边界与验收标准

### Out of Scope（本阶段不做）
- 不改 `electron-builder` 打包与 FFmpeg 夹带逻辑（留到 Phase 2）。
- 不做 MCP Server 与全站英文翻译（留到 Phase 3）。
- 不动 `bili_scribe/**` 与 6 份字节锁定提示词 `video_workbench/resources/prompts/*.txt`。

### Definition of Done（验收标准）
- [ ] 产出一份基于真机实测的《剪映 6.x+/CapCut 草稿兼容性实测结论》，并在 UI 与文档中完成对应提示闭环。
- [ ] 使用同一条真实切片工程，分别导出 `otio`、`fcpxml`、`premiere_xml`（若纳入），至少在 DaVinci Resolve（和/或 Premiere Pro / Final Cut Pro）中实机导入验证时间轴片段起止时间与音视频同步无偏差，且全流程有 `pytest` 回归测试覆盖。
- [ ] 对一条含章节的 30 分钟+ 视频导出 Markdown/Obsidian 目录，在本地 Markdown 阅读器中打开图片路径 100% 正常渲染，Frontmatter 与时间码链接完整。
- [ ] 实测 1 条 YouTube 长视频（带章节与字幕）与 1 条无字幕视频从解析到导出完整走通，异常错误码与提示文案清晰无 raw traceback。

---

## 7. 新对话开场提示词（直接复制使用）

```text
我已完成 VideoWorkbench 的 Electron 新壳打磨，现在准备启动开源增长路线图的 Phase 1（核心护城河加固：NLE 交接排雷与扩面 + 知识出口闭环 + YouTube 同等待遇）。

请你先只读阅读以下资料建立上下文（先不要修改任何代码）：
1. docs/roadmap/00-overview.md
2. docs/roadmap/phase-01-nle-and-knowledge-moat.md
3. docs/research/2026-12-01-videoworkbench-competitors.md
4. AGENTS.md 与 video_workbench/core/nle.py、frames.py、summarizer.py

读完后严格按照 `grill` 技能（C:\Users\b1596\.gemini\config\plugins\dsh-utility-skills\skills\grill\SKILL.md）与我分轮对齐 phase-01 中的决策点，等全部拍板后再制定实施计划。
```
