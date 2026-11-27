# 字幕 AI 管线全面升级（执行档位 + 智能断句 + 纯纠错优化 + 全局术语 + 缓存与导出层去标点）· 决策记录

> 状态：D0–D10 已全部确认；D9 受控实测已完成并拍板——「反思精译（Reflect）」保留为 `subtitle.translate` / `core/translator.py` 的可选参数（默认 `standard`），不进设置页、不改 `config.py` / `TranslateConfig`。
> 拷打强度：5 档（拷打：严格挑战前提，直到重要未知基本暴露）。记录方式：结论 + 理由。
> 协作模式：开启智能体团队协作（多子代理按独占写权分 Wave 并发执行，主控 `lead` 统一审查、用户确认与 Git 存档）。
> 目标版本：`0.4.0`（当前基线 `0.3.15` / `85008ef`，完成后抬版本号、打包 `VideoWorkbench.exe` 并通过冻结验收、推送 GitHub 并发布 `v0.4.0` Release）。

---

## 一、已确认决策（D0–D10）

| 编号 | 议题 | 选择 | 结论与理由 |
|---|---|---|---|
| **D0** | 拷打强度、记录与团队交付节奏 | **5 档（拷打）+ 开启智能体团队协作（多子代理分 Wave 并发）+ 分阶段确认并 Git 存档 + `v0.4.0` Release** | 涉及字幕 AI 核心管线、服务商执行档位与底层 `ChatClient` / `JobManager` 契约改造，先用 5 档拷打排尽隐含冲突与老数据兼容边界；执行期由主控 `lead` 启用智能体团队协作，严格按独占写权分 Wave 并发派发子代理、独立只读审查并做真机验收，每阶段经用户明确确认后再由 `lead` 按显式 `pathspec` 提交 Git。 |
| **D1** | 多路线架构定位（云端大模型 / 云端小模型 / 本地小模型） | **1 套统一 OpenAI 兼容执行引擎 + 2 类执行档位（云端非思考档 + 本地外置档），不内嵌本地推理引擎** | ①「云端通用大模型关思考+高并发」与「云端小模型」均走 OpenAI 兼容 HTTPS 协议，合并为同一套云端执行路径并通过档位参数调优，消除重复 Owner 与假抽象；<br>②「本地小模型」作为一等公民接入外置 `llama-server` / Ollama（免空 `api_key`、单并发、小批、并入 `heavy` 显存互斥池），避免把 `llama.cpp`/CUDA DLL 捆进安装包导致体积暴涨与跨任务 OOM。 |
| **D2** | 「智能断句」与「字幕优化」解耦及无 `words` 分流 | **正式解耦为两阶段（`subtitle.split` + 1 对 1 纯纠错 `subtitle.optimize`），并按有无真实词级时间戳 `words` 分流** | 实查真实数据库 `~/.bili-scribe/bili-scribe.db`（15 个 `wb_transcript` 项目）：7 个 `faster-whisper large-v3-turbo` 项目 100% 含词级时间戳 `words`（`backwards=0`），**8 个（B 站平台字幕 / 外部导入）完全没有 `words`**（其中 3 条单段平均达 62–88 字）。<br>有 `words` 走词级精确语义切分；无 `words` 默认跳过断句只做 1 对 1 纯纠错（另提供显式开关「按字数比例估算切分超长句」），保护无词级项目不被静默伪造时间戳导致音画漂移。 |
| **D3** | 智能断句产品形态与回滚契约 | **拆成独立模块 `subtitle.split`（字幕页 + 流水线均有入口，整份预览 + 一键应用 + 快照回滚）；`subtitle.optimize` 保持纯 1 对 1 逐行 diff 零破坏** | `0.3.15` 已建立基于原段 `id` 1 对 1 的 `accepted_ids` 分页勾选与 `pending_optimize` 恢复摘要条；重断句会改变总段数与段 ID，物理上无法逐段部分勾选。独立成 `subtitle.split` 后，断句走整份统计/抽样预览 + 写 `transcript.prev.json` 快照可一键回滚，而优化阶段完全保持原交互与恢复契约。 |
| **D4** | 质量与效率上限增强范围 | **纳入 3 项（全局专名提取 + 批次磁盘缓存 + 优化失败批一键重试）；「反思精译」暂挂待实测** | ① **前置全局专名/术语提取**（默认开）：全片 1 次调用喂标题/简介/抽样字幕/已有总结摘要，抽出 20–40 条专名与领域口吻，按字幕指纹跨断句/优化/翻译共享复用，根治分批前后专名与译名漂移；<br>② **批次级本地磁盘缓存**：落 `storage.cache_root/subtitle-ai/`（默认 7 天 TTL），长视频中断/重跑不重复烧 token，并提供统计与一键清理入口；<br>③ **优化失败批一键重跑**：允许在预览面板仅重跑失败批次；<br>④ **翻译反思精译（Reflect）** 因输出 token 约 ×2.5–3，待阶段 1 后实测真实 token 消耗再决定做不做。 |
| **D5** | 服务商执行档位配置落点 | **下沉到每张「服务商卡片」（运行档位预设 + 折叠高级区），只落 `workbench.json`** | 并发上限（1–32）、关思考协议、批大小覆写、JSON 约束与「是否占用本机 GPU 并入 `heavy` 池」均属于服务端点属性。下沉到 `LlmProviderConfig` 后切换服务商即自动切换并发与显存护栏，不污染共享 `config.yaml`；`local` 档默认放行空 `api_key`、并发 `1`、批大小缩窄（优化 15 / 翻译 8）、默认开启 `local_gpu`。原全局 `subtitle.concurrency` 保留作未显式覆盖时的兜底。 |
| **D6** | 关思考协议兼容与 `reasoning_tokens` 可见性 | **按服务商选协议 + 400 未知参数自动剥离重试 1 次 + `reasoning_tokens` 统计与软告警（不阻断）** | 既有实测已证明部分中转端点忽略 `enable_thinking: false`，严校验端点又可能因未知字段拒收 400。因此客户端遇 400/422 未知字段自动退回无思考字段重发 1 次；同时在 `llm.test` 与任务日志/结果中显式暴露 `reasoning_tokens` 及占比，若配了关思考仍测出 `reasoning_tokens > 0` 则发黄色告警提醒换非思考模型，但不强行中断兜底运行。 |
| **D7** | 流水线依赖、内置预设与模型槽位 | **`subtitle.optimize` 不强依赖 `subtitle.split`；内置 `refine_sub_summary` 升级；新增 `llm.tasks.split`** | 保持 `subtitle.optimize` 仅依赖 `transcribe`，确保用户老自定义模式 100% 兼容不报错；内置 `refine_sub_summary` 升级为 `transcribe → subtitle.split → subtitle.optimize → summary.run → publish.note`（遇无 `words` 字幕 `subtitle.split` 自动跳过不阻断）；新增 `llm.tasks.split` 留空时先回退 `refine` 再回退默认模型，支持未来给断句单独挂极速模型。 |
| **D8** | 去行尾标点与单次补充上下文 | **去行尾标点仅做在导出/烧录层（默认关）；`glossary` 共用给优化与翻译；字幕页加默认折叠「补充术语/背景」框** | 保留库内标点以保护下游「内容总结」断句与语义；导出/烧录面板提供开关按需去除行尾逗号/句号/顿号（保留问号/感叹号等）。全局 `subtitle.translate.glossary` 同步喂给优化阶段；字幕页优化/翻译面板增设默认折叠的单次「补充术语/背景」输入框，兼顾冷门专名纠错与界面简洁。 |
| **D9** | 反思精译与网关摸底实测门禁 | **已完成（实测 3 次真实调用）：反思精译保留为可选 RPC 参数，不进设置页、不改 `TranslateConfig`** | 遵循 `AGENTS.md` 真实模型调用预算闸：用新 `ChatClient` 跑最小真实字幕批（15 段 / 101 汉字），实测 `workbuddy/glm-5.3-flash` 的 `reasoning_tokens`/速度，以及同批「标准翻译 vs 反思精译」的真实 token 与译文质量对比。实测读数：`calls=3`；最小优化 total 602 / 5.825s，标准翻译 total 584 / 5.924s，反思精译 total 939 / 8.486s；反思档真两轮总 token ≈ 标准 2.6×、延迟 +43.2%。结论：保留 `mode="reflect"`（默认 `"standard"`），两轮实现，缓存键含 `mode` 与 `prompt_hash`；阶段 3 才在字幕页加默认不勾选的「本次启用反思精译」。 |
| **D10** | 版本号、历史兼容与发版门禁 | **抬至 `0.4.0`；100% 向后兼容旧 `kind="merge"` 优化结果；完整回归/真机截图/打包/GitHub Release** | 旧版 `wb_job` 中已存在且含 `kind="merge"` 空串合并指令的待应用优化结果，升级后必须仍能正常恢复、勾选并应用落库；不碰 `bili_scribe/` 与字节锁定文件；分阶段经用户确认后 Git 提交，最终打包并通过 `scripts/accept_frozen_package.py`，发布 `v0.4.0` Release。 |

---

## 二、已拍板项与暂未确定项

1. **翻译「反思精译（Reflect）」已拍板**：D9 实测完成后由用户确认——保留为可选 RPC 参数（默认 `standard`，可选 `reflect`），不进设置页、不改 `config.py` / `TranslateConfig`。
2. **暂无其他暂未确定项**：后续如有新增，按本文件原有格式补录。

---

## 三、分阶段执行总览

| 阶段 | 范围与核心交付 | 闸门 |
|---|---|---|
| **阶段 1** | 底层引擎与配置底座：`config.py`（档位与新配置项）、`infra/llm.py`（关思考/400 降级/`reasoning_tokens`/空 key）、`app/jobs.py`（动态 `pool` 覆盖）、`subtitle_concurrency.py`（上限提至 32）、`infra/subtitle_cache.py`、`core/subtitle_context.py` | 定向单测 + `test_config_shared.py` + `test_llm_thinking_key_survives.py` + `test_job_pool.py` + `ruff` → **用户确认后 Git commit** |
| **检查点** | **D9 受控实测（≤3 次真实调用）**：现用 `magpie` 候选模型 `reasoning_tokens` 摸底 + 标准翻译 vs 反思精译对比 | 用户拍板「是否启用反思精译」 |
| **阶段 2** | 字幕 AI 管线：`core/subtitle_split.py` + `prompts/subtitle_split.md`、`core/subtitle_llm.py`（1 对 1 纯纠错 + 相似度 + 反馈 Loop + 失败批重试 + 旧 `kind="merge"` 兼容）、`core/translator.py`、`core/subtitles.py`（导出层去标点）、`core/task_modes.py`、`app/service.py`（RPC 与流水线接线） | 定向单测 + 全量离线后端测试 + `ruff` → **用户确认后 Git commit** |
| **阶段 3** | 前端 UI 与全量验收：`app.js`、`settings.js`、`subtitles.js`、`newtask.js`、`mock.js`、`app.css` + `frontend_test.js` + `test_subtitle_ai_v2_ui.py` | `de-slop` 双皮肤双尺寸截图 + `npm run test:wb` + 全量 `pytest tests/wb -q` + `ruff` → **用户确认后 Git commit** |
| **阶段 4** | 发版交付：`video_workbench/__init__.py`（`0.3.15 → 0.4.0`）→ `scripts/build_wb.py` → `scripts/accept_frozen_package.py` → `git push` + `gh release create v0.4.0` | 冻结包九项自检全绿 & GitHub Release 在线 |
