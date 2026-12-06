# VideoWorkbench 开源发布与增长路线图（Electron 新壳完成后启动）

- 制定日期：2026-12-01
- 战略目标：**GitHub 开源竞争与外部自然增长**
- 启动前提：待 [Desktop Pro Redesign](file:///c:/Users/b1596/Desktop/videoworkbench（dsh）/repo/docs/plan-desktop-pro-redesign.md)（M0–M6）按产品体验标准打磨满意后再正式进入本路线图；不抢发半成品 `v1.0`。

---

## 一、差异化定位锚点（为什么陌生人要 Star 并留下）

基于 [VideoWorkbench GitHub 与市场竞品深度调研](file:///c:/Users/b1596/Desktop/videoworkbench（dsh）/repo/docs/research/2026-12-01-videoworkbench-competitors.md)，「AI 长切短短视频工厂」在 GitHub（`AutoClip` 19.6k、`OpenShorts` 10.1k）和国内（`HotClip`）已是红海。VideoWorkbench 不应正面卷花字动效模板，而应锁死以下定位：

> **Local-first AI Video Workbench for Deep Creators**  
> 粘贴一条长视频 / B 站 / YouTube 链接或拖入本地录播，本地一次 ASR 转录，同时产出：**结构化图文笔记（带关键帧截图） + 精修双语字幕 + 可导入达芬奇 / Premiere / 剪映精修的粗剪时间轴**（MIT 协议、零订阅、BYOK/本地模型、素材不上传）。

核心区隔：**竞品割裂在「切片工厂」「视频笔记」「字幕翻译」「NLE 剪辑」四个孤岛里，VideoWorkbench 是唯一把「长视频知识拆解 + 源时间轴精修/NLE 交接 + B 站人机协同闭环」统一在 MIT 原生专业桌面壳中的开源工作台。**

---

## 二、阶段 0（Phase 0）：换壳完成后的技术地基与预埋定案（已拍板）

详细技术契约与验收门禁见 [decisions-oss-roadmap-phase0.md](../decisions-oss-roadmap-phase0.md)，核心定案如下：

1. **前端强类型 i18n + 后端语义码解耦**：`desktop/src/i18n/` 自建零依赖字典（`zh-CN.ts` 真源导出 `I18nKey`）；后端错误与状态载荷 additive 追加 `msg_code` / `note_code` + 参数，不改既有中文 `message`/`note`（保证 CLI 与全量 `tests/wb` 零破坏）。
2. **彻底去 `bili-scribe` 耦合（单文件 `workbench.json` + 独立 `wb.db`/`key.bin`）**：废除 `config.yaml` 与 `bili_scribe.config` 继承，唯一配置真源改为 `~/.video-workbench/workbench.json`（含 `schema_version: 1`，写单读双兼容旧 yaml 导入）；全新安装默认落 `~/.video-workbench/wb.db` 与 `key.bin`，探测到旧 `~/.bili-scribe/bili-scribe.db` 时提供一次性分层只读导入（只搬 `wb_*` 表与可选登录态，对旧目录零写入）。
3. **NLE 通道契约升级**：`nle.info` additive 暴露 `default_channel: "otio"`、`otio → bundle → jianying` 排序、`tier`/`compat_status`/`compat_code`/`capabilities`；`clip_deliver` 后端默认参数维持兼容，前端由 `nle.info` 驱动推荐顺位与剪映 5.9.x 版本提示位。
4. **跨平台接口隔离护栏**：Win32 专属能力（Named Pipe、Job Object、Mica、注册表主题）收口在 `desktop/electron/platform/`，渲染层禁手拼 `\` 路径，为后续 Phase 5 macOS 移植防拆墙。

---

## 三、电子壳完成后的迭代总览（Phase 0–5）

每个阶段独立成档，适合在对应阶段开启一个全新对话，先跑 `grill` 拍板后再转 `oil-plan` 实施：

| 阶段 | 文档 | 核心目标 | 前置依赖 | 对应竞品缺口 / 威胁 | 是否阻塞 v1.0 首发 |
| --- | --- | --- | --- | --- | --- |
| **Phase 0** | [decisions-oss-roadmap-phase0.md](../decisions-oss-roadmap-phase0.md) | **技术地基与去耦合**：强类型 i18n + 单文件 `workbench.json` 与独立 `wb.db`/`key.bin` + NLE 通道契约升级 + 跨平台适配器护栏 | Electron 新壳（M0–M6）打磨满意 | 消除双文件/共享库耦合包袱，冻结 `Phase 1–3` 前后端扩展契约 | **是（阻塞 Phase 1–3）** |
| **Phase 1** | [decisions-oss-roadmap-phase1.md](../decisions-oss-roadmap-phase1.md) · [phase-01](phase-01-nle-and-knowledge-moat.md) | **核心护城河加固（已拍板）**：剪映 5.9.x 收窄与 `11.5.3` 实测 + `fcpxml` 默认 / 5 通道多选粗剪与伴生 `.srt` + `1280px` Obsidian 图文包 + YouTube 一等公民（`SCHEMA_VERSION = 8`） | Phase 0 完成 | 规避剪映加密高频差评；对标 `Eddie AI`/`Gling` 与 `BiliNote`/`BibiGPT` | **是（阻塞 v1.0）** |
| **Phase 2** | [decisions-oss-roadmap-phase2.md](../decisions-oss-roadmap-phase2.md) · [phase-02](phase-02-zero-friction-packaging-and-decoupling.md) | **零摩擦安装与开箱体验（已拍板）**：专用零 GPL Sidecar（去旧壳 + 去 PyAV）+ 内置 LGPL FFmpeg 与软编兜底链 + Electron 3 分钟首启向导（Ollama/LM Studio 探测 + 内置演示短片）+ NSIS/便携 ZIP + CI 与 Windows Sandbox 纯净机终验 | Phase 0–1 确定边界与 NLE 依赖 | 消除开源视频工具最大流失点（环境部署劝退），对齐 `AutoClip` 开箱体验 | **是（阻塞 v1.0）** |
| **Phase 3** | [decisions-oss-roadmap-phase3.md](../decisions-oss-roadmap-phase3.md) · [phase-03](phase-03-mcp-agent-and-i18n.md) | **2026 分发杠杆（已拍板）**：零依赖 `stdio` MCP Server（Sidecar `--mcp` + 12 工具 + 零发布红线 + `SKILL.md`）+ 全站 `zh-CN`/`en-US` 双语热切换（含主进程与后端语义码）+ 零字节锁侵入英文总结/Obsidian 导出 | Phase 0–2 契约与界面文案稳定 | 补齐 2026 年 `AutoClip`/`OpenShorts`/`HotClip` 标配 MCP 入口；打开英文区天花板 | **强烈建议随 v1.0 同步** |
| **Phase 4** | [decisions-oss-roadmap-phase4.md](../decisions-oss-roadmap-phase4.md) · [phase-04](phase-04-open-source-launch-and-seed-beta.md) | **公开仓脱敏、双语门面、CI/CD 实跑与 `v1.0.0` 自用首发（已拍板）**：工作树瘦身与隐私清零 + 防回流门禁 + 应用图标补齐 + 双语根 `README` 与治理模板 + PR CI 与远端打包预演 + 纯净 Win11 VM 终验（演示视频与社区推广顺延至自用稳定后） | Phase 1–3 全部闭环 | 解决内部路径泄漏、无公开根 `README`、图标缺失与远端 CI 未实跑盲区 | **v1.0 首发关口** |
| **Phase 5** | [phase-05-post-launch-second-curve.md](phase-05-post-launch-second-curve.md) | **第二增长曲线**：macOS Apple Silicon 移植 + 弹幕/YouTube Heatmap 多信号选段 + 后端超大单文件拆分与社区可持续机制 | `v1.0.0` 首发且获得真实外部留存/反馈信号 | 释放 Mac 本地算力用户群；提升长视频高光命中率与社区 PR 可维护性 | 否（`v1.1+` / `v1.2+`） |

---

## 四、全阶段战略不做清单（Non-Goals）

1. **不做** `AutoClip` 式的 36 套花字、GSAP 重锤/流光、3D 景深短视频模板（这是红海且与专业工作台调性冲突）。
2. **不做** 无人值守全自动多平台矩阵发布/刷评论（平台风控与封号投诉会反噬项目声誉）。
3. **不在 Windows `v1.0.0` 稳定前** 双线硬开 macOS 或 Linux 桌面打包。

---

## 五、全阶段共通仓库红线

所有阶段开启新对话规划与实现时，必须严守以下仓库边界（源自 [AGENTS.md](../../AGENTS.md) 与 [decisions-desktop-pro-redesign.md](../decisions-desktop-pro-redesign.md)）：

- **MIT 协议守卫**：全仓保持 MIT License，严禁拷贝或引入 GPL/AGPL 组件（特别警惕 `HotClip` AGPL-3.0、`VideoCaptioner`/`pyVideoTrans` GPL-3.0、`LosslessCut` GPL-2.0、GPL 版 FFmpeg 构建）。
- **零 TCP 端口与严格 CSP**：渲染端保持 `connect-src 'none'`，仅允许 Named Pipe（后续 macOS 扩展为 Unix Domain Socket）与只读 `wb-media://` 本地流媒体协议；MCP Server 采用 `stdio` 模式，不开监听端口。
- **既有资产禁改区**：严禁修改 `bili_scribe/**` 与 6 份字节锁定提示词 `video_workbench/resources/prompts/*.txt`。
- **工作节奏**：每个阶段单独开一个新对话，先走 `grill` 把文档中的待拍板问题问透拍板，再生成 `oil-plan` 并按小步确认存档执行。

---

## 关联参考

- 阶段 0 技术决策档案：[docs/decisions-oss-roadmap-phase0.md](../decisions-oss-roadmap-phase0.md)
- 阶段 1 技术决策档案：[docs/decisions-oss-roadmap-phase1.md](../decisions-oss-roadmap-phase1.md)
- 阶段 2 技术决策档案：[docs/decisions-oss-roadmap-phase2.md](../decisions-oss-roadmap-phase2.md)
- 阶段 3 技术决策档案：[docs/decisions-oss-roadmap-phase3.md](../decisions-oss-roadmap-phase3.md)
- 阶段 4 技术决策档案：[docs/decisions-oss-roadmap-phase4.md](../decisions-oss-roadmap-phase4.md)
- 竞品调研依据：[docs/research/2026-12-01-videoworkbench-competitors.md](../research/2026-12-01-videoworkbench-competitors.md)
- 新壳决策档案：[docs/decisions-desktop-pro-redesign.md](../decisions-desktop-pro-redesign.md)
- 新壳施工任务书：[docs/plan-desktop-pro-redesign.md](../plan-desktop-pro-redesign.md)
- 既有项目说明：[README-VideoWorkbench.md](../../README-VideoWorkbench.md)
