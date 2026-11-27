# VideoWorkbench `v0.4.0` 字幕 AI 管线全面升级 · 执行任务书（交 DeepSeek 智能体团队并发执行）

> **版本**：v2.0（2026-11-26 · 智能体团队协作 & 多子代理 Wave 并发执行版）
> **执行者**：DeepSeek（由主控代理 `lead` 统筹；**必须开启智能体团队协作 / 多子代理并发分派模式执行**，无前序对话上下文亦可直接按本文逐 Wave 派工执行，**严禁 `lead` 单线程包办代码编写**）
> **目标版本**：`0.3.15` → **`0.4.0`**（当前基线 commit：`85008ef`）
> **权威决策依据**：`docs/decisions-subtitle-ai-v2.md`（D0–D10，已完成 5 档 `grill` 拷打）
> **工程纪律依据**：`AGENTS.md`（字节锁、大文件局部 `edit`、`%TEMP%` 牙齿隔离、真实调用 ≤3 次预算闸）与 `DESIGN.md`（纯 token、双皮肤、`de-slop` 减法清单）。**本机解释器固定为 `C:/Users/b1596/Desktop/视频内容总结/.venv/Scripts/python.exe`（Python 3.14.0）；不得使用 `py -3.14`。**

---

## 一、目标、实测基线与改动边界

### 1.1 问题背景与实测基线
1. **现状瓶颈（来自本机 `~/.bili-scribe/bili-scribe.db` 与 `~/.video-workbench/workbench.json` 现读）**：
   - 当前 `llm.tasks.refine` 与 `llm.tasks.translate` 指向 `magpie/trae-cn/deepseek-v4.1-flash-max`，`ChatClient.chat` 未透传任何关思考参数，且 `service.py` 将长总结的 `max_tokens=32768` 原样透传给字幕批处理。
   - 真实任务 `job_c498923c3340`（3232 段 / 108 批）耗时 **2113.0s（35.2 分钟）**；`job_ec76af1480d0`（447 段 / 15 批）耗时 **1231.0s（20.5 分钟）** 且 **5/15 批**因思考模型过度润色触发 `check_batch` 长度校验失败（`s2 疑似扩写 72 → 159 字；s5 太长 509 字`）。
2. **本机硬件与数据基底**：
   - GPU：`NVIDIA GeForce RTX 4060 Laptop GPU`（8188 MiB 总显存，日常桌面占 ~3.45 GiB 后空闲 ~4732 MiB）；4B Q4_K_M 可全放显存，7B–9B Q4_K_M 需清理显存并与 `faster-whisper` / `h264_nvenc` 互斥防 OOM。
   - 字幕库 `wb_transcript` 共 15 个项目：**7 个 Whisper 项目 100% 含词级时间戳 `words`**（抽检 47,211 词条 `backwards=0`，但中文含 10%–17% 多字 token 如 `'之前'`/`'大的'`）；**8 个平台/外部字幕项目无 `words`**（其中 3 条单段平均达 62–88 字）。
3. **升级核心目标**：
   - 将原设想「云端大模型关思考 / 云端小模型 / 本地小模型」收口为 **1 套统一 OpenAI 兼容执行引擎 + 2 类执行档位（云端非思考档 + 本地外置档）**；
   - 吸收 VideoCaptioner 精华：把 **智能断句（`subtitle.split`）** 与 **1 对 1 纯文本纠错（`subtitle.optimize`）** 彻底解耦，去掉优化阶段时间戳输入，注入全局专名上下文与单次补充术语，加入 `SequenceMatcher` 逐条相似度防护 + 定向错误反馈 Loop + 批次磁盘缓存 + 失败批重跑；
   - 补齐本地外置模型动态进入 `heavy` 显存互斥池、关思考协议兼容与 `reasoning_tokens` 软告警、导出/烧录层可选去行尾标点，全量向后兼容旧 `kind="merge"` 优化结果。

### 1.2 改动范围围栏（Scope Fence）与 Wave 独占写权映射

**同一 Wave 内任意两个并发子代理的独占可写文件 100% 不相交，严禁跨界写入：**

| 阶段 / Wave | 唯一写入所有者 | 独占可写文件清单 | 核心职责 |
|---|---|---|---|
| **阶段 0** | `lead` | 仅暂存 `docs/decisions-subtitle-ai-v2.md`<br>`docs/plan-subtitle-ai-v2.md` | 检查基线干净度，将两份文档先 `git add` 防丢失 |
| **阶段 1 · Wave 1A**（并发） | `agent-1a-config-llm` | `video_workbench/config.py`<br>`video_workbench/infra/llm.py`<br>`video_workbench/core/subtitle_concurrency.py`<br>`tests/wb/test_config.py`<br>`tests/wb/test_config_shared.py`<br>`tests/wb/test_llm_chat.py`<br>`tests/wb/test_llm_thinking_key_survives.py` | 服务商执行档位、`llm.tasks.split`、`SubtitleConfig` 新字段、`ChatClient` 关思考/400 降级/`reasoning_tokens`/空 key 放行、并发上限 32 |
| **阶段 1 · Wave 1A**（并发） | `agent-1b-pool-cache-context` | `video_workbench/app/jobs.py`<br>`video_workbench/infra/subtitle_cache.py`（新建）<br>`video_workbench/core/subtitle_context.py`（新建）<br>`video_workbench/resources/prompts/subtitle_glossary.md`（新建）<br>`tests/wb/test_job_pool.py`<br>`tests/wb/test_subtitle_cache_context.py`（新建） | `JobManager.submit` 动态 `pool` 覆盖、批次级本地磁盘缓存（TTL/stats/clear）、前置全局专名提取（跨三阶段指纹共享） |
| **检查点 D9** | `agent-d9-probe` | **仓库内零写入**（仅读写 `%TEMP%\wb-d9-*`） | 受控实测（≤3 次真实调用）：摸底 `magpie` 候选非思考模型 + 对比「标准翻译 vs 反思精译」真实 token 与译文 |
| **阶段 2 · Wave 2A**（并发） | `agent-2a-split` | `video_workbench/core/subtitle_split.py`（新建）<br>`video_workbench/resources/prompts/subtitle_split.md`（新建）<br>`tests/wb/test_subtitle_split.py`（新建） | 词级多字 token 字符展开与回溯对齐、500 字静音块切分、`<br>` 反馈 Loop、规则降级、无 `words` 分流 |
| **阶段 2 · Wave 2A**（并发） | `agent-2b-optimize-export` | `video_workbench/core/subtitle_llm.py`<br>`video_workbench/resources/prompts/subtitle_optimize.md`<br>`video_workbench/core/subtitles.py`<br>`tests/wb/test_subtitle_llm.py` | 1 对 1 纯纠错（去时间戳与去合并提示）、`SequenceMatcher` 相似度、反馈 Loop + 二分拆批、缓存、失败批重试、兼容旧 `kind="merge"`、导出层 `strip_trailing_punctuation()` |
| **阶段 2 · Wave 2A**（并发） | `agent-2c-translate` | `video_workbench/core/translator.py`<br>`video_workbench/resources/prompts/translate.md`<br>`tests/wb/test_translator.py`<br>*(若 D9 拍板启用反思精译，另含 `video_workbench/resources/prompts/translate_reflect.md`)* | 接入共享专名上下文、单次补充背景、批次缓存、`reasoning_tokens` 统计与（若启用）`reflect` 模式 |
| **阶段 2 · Wave 2B**（Wave 2A 后） | `agent-2d-service-pipeline` | `video_workbench/core/task_modes.py`<br>`video_workbench/app/service.py`<br>`tests/wb/test_service_translate.py`<br>`tests/wb/test_subtitle_export_rpc.py`<br>`tests/wb/test_task_modes.py` | `subtitle.split.*` / `subtitle.cache.*` RPC、`llm.test` 思考 token 回传、档位并发/批大小解析、`local_gpu` 动态 `pool="heavy"`、流水线升级与导出 `strip_punctuation` |
| **阶段 3 · Wave 3A**（并发） | `agent-3a-settings-ui` | `video_workbench/web/js/pages/settings.js`<br>`video_workbench/web/js/app.js` | 服务商卡运行档位与折叠高级区、`taskmap` 加 `split`、缓存统计与清空按钮、`JOB_TYPE_LABELS` 加 `subtitle.split` |
| **阶段 3 · Wave 3A**（并发） | `agent-3b-subtitles-ui` | `video_workbench/web/js/pages/subtitles.js`<br>`video_workbench/web/js/pages/newtask.js` | 工具栏「智能断句」与整份预览/回滚、折叠「补充术语/背景」框、失败批重试、导出「去行尾标点」、思考告警条、`newtask.js` 同步 `subtitle.split` |
| **阶段 3 · Wave 3A**（并发） | `agent-3c-mock-css` | `video_workbench/web/js/mock.js`<br>`video_workbench/web/css/app.css` | 补齐新配置/档位与 `subtitle.split.*` / `subtitle.cache.*` mock；断句预览、告警条、服务商折叠区纯 token 样式 |
| **阶段 3 · Wave 3B**（Wave 3A 后） | `agent-3d-parity-qa` | `tests/wb/frontend_test.js`<br>`tests/wb/test_subtitle_ai_v2_ui.py`（新建）<br>`scripts/shoot_wb.py` | JS 契约同步、Playwright 真后端验收与双皮肤双尺寸截图、`%TEMP%` 牙齿验红（**严禁修改 `video_workbench/**`**） |
| **阶段 1–3** | `spec-and-quality-reviewer` | **无（纯只读 Read-Only）** | 每阶段结束后执行 Spec Compliance + Code Quality + De-Slop 独立审查并签发 `APPROVED` |
| **阶段 4** | `lead` | `video_workbench/__init__.py` | 阶段 3 获用户验收确认后抬版本 `0.3.15 → 0.4.0`、打包、冻结验收、打 tag 发 Release |

### 1.3 严禁改动清单（硬红线）
1. **`bili_scribe/` 与全部字节锁定路径**：`video_workbench/core/summary/roles.py`、`video_workbench/core/summary/summarizer.py`、`video_workbench/infra/notecache.py`、`video_workbench/resources/prompts/*.txt`。`tests/wb/test_summary_drift.py` 与 `tests/wb/test_git_no_normalization_on_locked_paths.py` 必须全程 100% 绿。
2. **`video_workbench/infra/db.py`**：**零数据库 schema 迁移**。不改 `wb_job` / `wb_transcript` / `wb_subtitle` 表结构；缓存落磁盘文件，任务状态仍存 `wb_job.result_json`。
3. **共享 `config.yaml` 键空间**：所有新增 `LlmProviderConfig`、`LlmTasksConfig`、`SubtitleConfig` 字段必须通过 `workbench.json` sidecar 读写，`to_bili_config()` 投影出的 `config.yaml` 不得含任何 `bili-scribe` 不认识的键。
4. **`video_workbench/web/css/tokens.css`**：禁止新增或修改色板变量，禁止在 `app.css` 中写死 `#RRGGBB` / `rgb()` / `rgba()`。

### 1.4 必须守住的既有契约锁清单
1. **`tests/wb/test_llm_thinking_key_survives.py`**：
   - `SECTIONS` 的 `llm` 字段表**严禁**出现 `path: "llm.thinking"`，rendered 页面**严禁**出现 label `"深度思考"`；同时 `LlmConfig.thinking`、`render_yaml` 输出和 `mock.js` 中的 `thinking` 键必须原样保留。
   - **合规做法**：服务商卡片里的关思考协议字段命名为 `thinking_protocol`（归属 `llm.providers[].thinking_protocol`，UI label 写 `"关思考协议"`），放在服务商卡片折叠区内，绝不进 `SECTIONS` 的顶层 `llm` 字段表。
2. **`tests/wb/test_config_shared.py` & `tests/wb/test_settings_contract.py`**：
   - `config.yaml` 只保留 `BILI_SECTIONS`；所有扩展键只在 `workbench.json` 中往返；`_fill()` 对未知键抛 `VALIDATION` 的严格校验保持不变，所有新增字段必须在对应 dataclass 显式声明并带向后兼容默认值。
3. **`tests/wb/test_job_pool.py`**：
   - 现有 `heavy` 静态池串行化与异常释放语义不得改变；`JobManager.submit` 的动态 `pool` 参数默认 `None`，未传时 100% 沿用注册期 `self._pools.get(job_type)`。
4. **`tests/wb/test_subtitle_optimize_ui.py` & 旧 `kind="merge"` 优化结果**：
   - 阶段 2 修改 `subtitle_llm.py` 后，`apply_changes()` 必须保留对 `after == ""`（`kind="merge"`）向相邻前段/首段合并时间轴的逻辑，确保 `0.3.15` 遗留在 `wb_job` 中的未应用优化成果仍可正常展示 `pending_optimize`、勾选与应用。
5. **`AGENTS.md` 第六节大文件编辑与测试隔离铁律**：
   - 改动 `config.py`、`service.py`、`settings.js`、`subtitles.js`、`mock.js`、`app.css`、`frontend_test.js` 等大文件时**严禁「read 全文 + write 整写」**，只准用 `edit` 局部替换并立即核查 `git diff --numstat`。
   - 新建 `tests/wb/*.py` 后由 `lead` 及时 `git add`（不 commit）防丢失；牙齿验红只准在 `%TEMP%` 副本或环境变量重定向路径下运行。

---

## 二、智能体团队协作架构与并发编排规范

> **硬性执行要求**：DeepSeek 主控代理（`lead`）**必须**开启智能体团队协作，使用子代理/团队并发派发工具按下面的 **Wave 拓扑图** 并发推进，**严禁 `lead` 单线程亲自写业务/测试代码**。

### 2.1 Wave 并发拓扑图

```text
[阶段 0] lead 检查基线 & git add docs/*.md
   │
   ▼
[阶段 1 · Wave 1A（2 代理并发）]
   ├── agent-1a-config-llm        (config.py + infra/llm.py + subtitle_concurrency.py + 底座测试)
   └── agent-1b-pool-cache-context (jobs.py + subtitle_cache.py + subtitle_context.py + 缓存/上下文测试)
   │
   ▼  lead git add 新文件 → spec-and-quality-reviewer 审查 → 用户确认 → lead git commit
[检查点 D9] agent-d9-probe（≤3 次真实调用，产物仅写 %TEMP%）→ 用户拍板「是否启用反思精译」
   │
   ▼
[阶段 2 · Wave 2A（3 代理并发）]
   ├── agent-2a-split           (subtitle_split.py + prompts/subtitle_split.md + test_subtitle_split.py)
   ├── agent-2b-optimize-export (subtitle_llm.py + prompts/subtitle_optimize.md + subtitles.py + test_subtitle_llm.py)
   └── agent-2c-translate       (translator.py + prompts/translate*.md + test_translator.py)
   │
   ▼  （Wave 2A 三路全部 DONE 后）
[阶段 2 · Wave 2B（1 代理汇聚接线）]
   └── agent-2d-service-pipeline (task_modes.py + service.py + service/export/task_modes 测试)
   │
   ▼  lead git add 新文件 → spec-and-quality-reviewer 审查 → 用户确认 → lead git commit
[阶段 3 · Wave 3A（3 代理并发）]
   ├── agent-3a-settings-ui     (settings.js + app.js)
   ├── agent-3b-subtitles-ui    (subtitles.js + newtask.js)
   └── agent-3c-mock-css        (mock.js + app.css)
   │
   ▼  （Wave 3A 三路全部 DONE 后）
[阶段 3 · Wave 3B（1 代理契约与真浏览器验收）]
   └── agent-3d-parity-qa       (frontend_test.js + test_subtitle_ai_v2_ui.py + shoot_wb.py)
   │
   ▼  spec-and-quality-reviewer（含 de-slop 审图）→ lead prove-it 汇报 → 用户确认 → lead git commit
[阶段 4] lead 抬版本 0.3.15 → 0.4.0 → build_wb.py → accept_frozen_package.py → git push & gh release v0.4.0
```

### 2.2 多智能体协作五条铁律
1. **Git 写操作唯一 Owner 为 `lead`**：任何实现/测试/审查子代理**严禁**跑 `git commit`、`git reset`、`git checkout`、`git restore`；新建文件由 `lead` 负责 `git add`（防丢失），获用户确认后 `lead` 必须用 `git commit -m "消息" -- <显式 pathspec>` 提交并 `git log --oneline -1` 现读核验。
2. **一卡一写者 & 独占文件锁**：同 Wave 内并发启动的子代理只能改自己 `Allowed Write Scope` 表内文件；如遇到需要读取其他并发子代理正在新建的接口签名时，严格以本文 **第 3 节冻结接口契约** 为准，不互相修改对方文件。
3. **上下文包（`SubagentContextPacket`）自包含投递**：子代理看不到 `lead` 的历史对话。`lead` 派工时必须把 **第 5 节对应子代理的完整指令包** 原样喂给它（Wave 2A/3A 在 D9 拍板后需补一句是否开启反思精译）。
4. **双阶段审查闭环**：每个阶段的最后一个 Wave 收口后，`lead` 必须唤醒 `spec-and-quality-reviewer` 先审规格合规（逐项对照 D0–D10 与第 3 节）、再审代码质量与 `de-slop`，拿到 `APPROVED` 才向用户汇报。若发现缺陷，派回对应独占 Owner 修复并复审。
5. **大文件局部编辑与 `%TEMP%` 牙齿隔离**：禁止「read 全文 + write 整写」；所有改完的 Python 文件必须过 `.venv/Scripts/ruff.exe check` 与 `format --check --diff`；牙齿（故意改坏验红）只准在 `%TEMP%` 副本或环境变量重定向路径做。

---

## 三、详细技术规格（冻结接口契约）

### 3.1 服务商执行档位与配置扩展（`video_workbench/config.py`）

1. **常量与 `LlmProviderConfig` 扩展（全进 `workbench.json`，向后兼容缺省字段）**：
   ```python
   PROVIDER_PROFILES = ("cloud_standard", "cloud_high", "local")
   THINKING_PROTOCOLS = (
       "auto",
       "enable_thinking",
       "chat_template",
       "reasoning_effort",
       "reasoning_budget",
   )
   ```
   `LlmProviderConfig` 新增字段：
   - `profile: str = "cloud_standard"`
   - `thinking_protocol: str = "auto"`
   - `concurrency: int = 0`（`0` = 按档位默认：`cloud_standard` 跟随全局 `subtitle.concurrency` 默认 3、`cloud_high` 为 `12`、`local` 为 `1`；显式值 `1..32`）
   - `optimize_batch_size: int = 0`（`0` = 按档位默认：云端 `25`、本地 `15`；显式值 `1..80`）
   - `translate_batch_size: int = 0`（`0` = 按档位默认：云端 `10`、本地 `8`；显式值 `1..50`）
   - `json_mode: bool = False`
   - `local_gpu: bool | None = None`（`None` 时跟随 `profile == "local"` 即为 `True`；显式 `True/False` 按显式值）
2. **唯一执行档位解析函数 `resolve_provider_execution(provider: Any, subtitle_cfg: Any = None) -> dict[str, Any]`**：
   - 返回固定键字典：
     `{"profile", "thinking_protocol", "concurrency", "optimize_batch_size", "translate_batch_size", "json_mode", "allow_empty_key", "local_gpu"}`
   - 规则：
     - `profile` 归一化后若不在 `PROVIDER_PROFILES` 回落 `"cloud_standard"`；
     - `thinking_protocol` 若不在 `THINKING_PROTOCOLS` 回落 `"auto"`；
     - `allow_empty_key = (profile == "local")`；
     - `local_gpu = (profile == "local") if getattr(provider, "local_gpu", None) is None else bool(provider.local_gpu)`；
     - `concurrency`：显式 `>0` 时 `clamp(1, 32)`；否则 `local -> 1`，`cloud_high -> 12`，`cloud_standard -> clamp(1, 32, subtitle_cfg.concurrency or 3)`；
     - `optimize_batch_size`：显式 `>0` 时 `clamp(1, 80)`；否则 `local -> 15`，云端 `25`；
     - `translate_batch_size`：显式 `>0` 时 `clamp(1, 50)`；否则 `local -> 8`，云端 `10`。
3. **扩展 `LlmTasksConfig`**：
   - 新增 `split: str = ""`。
   - `resolve_task_model(llm, task="")`：当 `task == "split"` 且 `tasks.split` 为空时，依次回退读取 `tasks.refine` → 默认服务商 + `llm.model`。
4. **扩展 `SubtitleConfig`（全进 `workbench.json`）**：
   - 保留 `concurrency: int = 3`（校验范围放宽到 `1..32`）；
   - 新增：`auto_glossary: bool = True`、`cache_enabled: bool = True`、`cache_ttl_days: int = 7`（`1..90`）、`split_max_cjk: int = 22`（`8..40`）、`split_max_en: int = 16`（`5..32`）、`split_allow_no_words: bool = False`。
5. **`public_view()` 与 `validate()`**：
   - `public_view()` 对当前生效服务商计算 `configured`：若 `resolve_provider_execution(active)["allow_empty_key"]` 为 `True`，则只需 `bool(active.base_url and (self.llm.model or active.models))`；否则仍需 `bool(self.llm.api_key)`（精确守住既有单测）。继续抹除全部 `api_key` 并只留 `key_tail`。
   - `validate()` 校验新增枚举与范围；未知键仍抛 `VALIDATION`。

---

### 3.2 `ChatClient` 升级（`video_workbench/infra/llm.py`）与并发调度器（`subtitle_concurrency.py`）

1. **`ChatClient.__init__` 扩展可选关键字参数（全带默认值，保持旧调用 100% 兼容）**：
   - `thinking_protocol: str = "auto"`、`allow_empty_key: bool = False`、`default_json_mode: bool = False`、`provider_profile: str = "cloud_standard"`。
   - `configured` 与 `require()`：当 `allow_empty_key=True` 时仅校验 `base_url` 与 `model` 非空；`_headers()` 仅在 `self.api_key` 非空时才写入 `Authorization` 头。
2. **`from_config` 装配**：
   - 从 `resolve_task_model`（或 `find_provider`）得到的 `provider_obj` 调 `resolve_provider_execution(provider_obj, getattr(cfg, "subtitle", None))`，注入 `thinking_protocol`、`allow_empty_key`、`default_json_mode`、`provider_profile`。
3. **关思考协议注入与 HTTP 400/422 自动剥离重试 1 次**：
   - `"auto"`：不注入；
   - `"enable_thinking"`：`payload["enable_thinking"] = False`；
   - `"chat_template"`：`payload["chat_template_kwargs"] = {"enable_thinking": False}`；
   - `"reasoning_effort"`：`payload["reasoning_effort"] = "none"`；
   - `"reasoning_budget"`：`payload["reasoning_budget_tokens"] = 0`。
   - `json_mode` 有效值为 `bool(json_mode or self.default_json_mode)` 时加 `payload["response_format"] = {"type": "json_object"}`。
   - 当请求带了思考抑制字段或 `response_format` 且上游回 HTTP `400` / `422`（注意区分模型不存在 vs 参数被拒，安全策略：**只要发出了思考抑制字段或 `response_format`，首次 400/422 即剥离这两类扩展字段原地重试 1 次**；若重试成功则记 `self.thinking_fallback = True`）。
4. **`reasoning_tokens` 统计与 `usage_summary()`**：
   - 新增线程安全计数 `self.reasoning_tokens = 0`（受 `self._lock` 保护）、`self.thinking_fallback = False`。
   - `_account()` 从 `usage.get("completion_tokens_details", {}).get("reasoning_tokens")`（兜底 `usage.get("reasoning_tokens")`）累加 `self.reasoning_tokens`。
   - 新增方法 `usage_summary() -> dict[str, Any]`，返回 `calls`、`prompt_tokens`、`completion_tokens`、`reasoning_tokens`、`total_tokens`、`reasoning_ratio`（`round(reasoning_tokens / max(1, completion_tokens), 4)`）、`thinking_protocol`、`thinking_fallback`。
   - 新增辅助函数 `thinking_warning(client) -> dict[str, Any] | None`：当 `getattr(client, "thinking_protocol", "auto") != "auto"` 且 `getattr(client, "reasoning_tokens", 0) > 0` 时返回 `{"code": "THINKING_NOT_SUPPRESSED", "reasoning_tokens": ..., "message": ...}`。
5. **`subtitle_concurrency.py`**：
   - `MAX_CONCURRENCY = 32`（原 `8`），其余 429 冷却（`3s → 6s → 12s`）与降半逻辑不变。

---

### 3.3 `JobManager` 动态并发池覆盖（`video_workbench/app/jobs.py`）

1. `submit(self, job_type: str, project_id: str | None = None, payload: dict[str, Any] | None = None, *, pool: str | None = None) -> dict[str, Any]`：
   - 当 `pool is None`：走现有 `self._pools.get(job_type)`（100% 兼容现有 `heavy` 静态测试）；
   - 当 `pool == ""`：本次不加池锁；
   - 当 `pool` 为非空字符串：若 `pool in self._pool_limits` 则本次使用该池，否则安全降级为无池（不抛异常）。
   - 将计算出的 `effective_pool` 传递给 `self._run(job_id, job_type, project_id, body, effective_pool)`（`_run` 保留 `pool_name: str | None = None` 默认参数以兼容直接测试）。

---

### 3.4 批次级磁盘缓存与前置全局专名提取（`infra/subtitle_cache.py` & `core/subtitle_context.py`）

1. **`video_workbench/infra/subtitle_cache.py`**：
   - 类 `SubtitleCache(root: str | os.PathLike[str], *, ttl_days: int = 7, enabled: bool = True)`：
     - 实际存储目录：`Path(root) / "subtitle-ai"`；
     - `make_key(namespace, *, model, prompt_hash, payload) -> str`：规范化 JSON 后 `sha256`；
     - `get(namespace, key) -> Any | None`：命中且未过期返回 `data`；过期则删文件返回 `None`；IO/JSON 损坏静默返回 `None`；
     - `set(namespace, key, data, *, model: str = "") -> None`：原子写（`.tmp` + `os.replace`）；
     - `stats() -> dict[str, int]`：`{"files": ..., "bytes": ..., "expired": ...}`；
     - `clear() -> dict[str, int]`：`{"removed": ..., "freed_bytes": ...}`。
2. **`video_workbench/core/subtitle_context.py` + `prompts/subtitle_glossary.md`**：
   - 函数 `fingerprint_segments(segments: Iterable[dict[str, Any]]) -> str`：`sha256("\n".join(str(s.get("text") or "") for s in segments))`。
   - 函数 `sample_segments_text(segments: Iterable[dict[str, Any]], max_chars: int = 2800) -> str`：沿全片等距均匀抽样若干片段拼成代表性文本。
   - 函数 `extract_context(segments, client, *, title="", description="", summary_hint="", glossary=None, extra_context="", cache=None, auto_glossary=True) -> dict[str, Any]`：
     - 先解析用户 `glossary` 与 `extra_context`；
     - 若 `auto_glossary=True` 且 `client` 可用：用 `fingerprint_segments` + `title` + `description[:300]` + `summary_hint[:400]` 查 `cache("context", ...)`；命中直接复用不调模型；未命中调 1 次 `client.chat` 按 `subtitle_glossary.md` 提取 `{"domain", "tone", "terms": [{"term", "aliases", "translation"}]}` 并写入缓存；失败则静默降级为空提取不阻断主流程。
   - 函数 `format_reference_block(ctx: dict[str, Any], *, extra_context: str = "", glossary_pairs=None) -> str`：把视频标题、领域口吻、提取专名、用户术语表与本次补充背景格式成统一 `<reference>` 注入串，供 `split` / `optimize` / `translate` 共用。

---

### 3.5 独立智能断句模块（`core/subtitle_split.py` + `prompts/subtitle_split.md`）

1. **核心入口 `split_subtitles(segments, client, *, max_cjk=22, max_en=16, allow_no_words=False, context_hint="", concurrency=3, chunk_chars=500, cache=None, cancel=None, on_progress=None, on_log=None) -> dict[str, Any]`**：
   - 先检测 `has_words = any(bool(seg.get("words")) for seg in segments)`。
   - **无 `words` 且 `not allow_no_words`**：立刻返回 `{"skipped": True, "reason": "no_word_timestamps", "segments": norm_items, "before_count": len(norm_items), "after_count": len(norm_items), "long_before": ..., "long_after": ..., "estimated_timestamps": False, "samples": [], "failed": [], "warnings": []}`。
   - **无 `words` 且 `allow_no_words=True`**：先用字符比例估算生成均匀虚拟 `words`（`estimated_timestamps = True`），再走统一断句流。
   - **有 `words` 词级字符展开与静音块切分**：
     - 展开所有 `words` 为 `CharUnit(char, start_ms, end_ms, word_idx, is_word_start, is_word_end)`；多字中文 token（如 `'之前'`、`[169420, 169780]`）按字数等分毫秒，保留原 `word_idx` 以便优先就近吸附词边界。
     - 目标每块约 `chunk_chars`（默认 500 字），在切点前后 `±30` 词内寻找**最大相邻词时间间隙**切开。
   - **LLM `<br>` 断句 + Agent Loop（`MAX_STEPS = 2`）**：
     - 喂纯文本（无时间戳、无编号），要求原文保持不变仅插 `<br>`（`temperature=0.1`），`context_hint` 作为专名保护参考；
     - 校验：`difflib.SequenceMatcher` 相似度 `>= 0.96`（不通过拼出 diff 位置反馈给模型重改）+ 每段 CJK `<= max_cjk` 字 / 拉丁 `<= max_en` 词（不通过点名超长段反馈继续插 `<br>`）；
     - 命中 `SubtitleCache("split", ...)` 直接复用。
   - **字符流回溯对齐 & 规则降级**：
     - 校验通过的块按字符流匹配回 `CharUnit` 生成精确的 `start_ms` / `end_ms` 与新 `words` 子集，确保严格 `0 <= start_ms < end_ms`；
     - 某块 2 轮仍失败或异常时，对该块执行规则降级（500ms 停顿切分 + 标点/连词切分 + 超长硬切），整片绝不因单块异常报错中断。
   - **返回结构**：`{"skipped": False, "reason": "", "segments": out_segments, "before_count": ..., "after_count": ..., "long_before": ..., "long_after": ..., "estimated_timestamps": ..., "samples": [{"before": ..., "after": [...]}][:10], "failed": ..., "model": ..., "usage": ..., "warnings": ...}`。

---

### 3.6 1 对 1 纯文本纠错（`core/subtitle_llm.py` + `prompts/subtitle_optimize.md`）与导出去标点（`subtitles.py`）

1. **`subtitle_llm.py`**：
   - `build_prompt(segments, template=None, *, reference="")`：去掉 `[start_ms-end_ms]`，改为纯 `{id: text}` JSON 映射 + 注入 `<reference>`；默认 `DEFAULT_BATCH = 25`。
   - `check_batch(before, after)`：
     - `id` 集合完全一致；无换行；`MAX_CHARS = 240`、`MAX_GROWTH = 2.0`、`MIN_RATIO = 0.25`；
     - 新增 **`difflib.SequenceMatcher` 逐条相似度校验**：空白归一后，原文 `<= 10` 字/词阈值 `0.30`，其余阈值 `0.70`；不通过报明确 `id: Original → Optimized` 错因。
   - `_run_group` 升级：**最多 2 轮定向反馈 Loop**（把 `problems` 作为下一轮 `user` 反馈让模型定向改）→ 仍失败或坏 JSON 走现有 **1 层二分拆批** → 全败记进 `failed` 且**严守原文不返回坏稿**；接入 `SubtitleCache("optimize", ...)`。
   - `optimize()` 新增可选参数 `reference: str = ""`、`cache: SubtitleCache | None = None`、`retry_segments: Iterable[str] | None = None`、`json_mode: bool = False`，返回补上 `usage` 与 `warnings`。
   - **`apply_changes()` 100% 保留对 `new == ""`（旧 `kind="merge"`）向相邻前段/首段合并的逻辑**，绝不删除。
2. **`subtitles.py`**：
   - 新增纯函数 `strip_trailing_punctuation(text: str) -> str`：去除行尾全半角逗号、句号、顿号、分号、冒号（`[，。、；：,;:\s]+$` 仅去末尾停顿标点，保留 `？?！!…》」”"` 与数字小数点）；
   - `format_vtt(..., strip_punctuation: bool = False)`、`format_ass(..., strip_punctuation: bool = False)` 与 `transcriber.format_srt` / `service.subtitle_export` 支持导出时按需剥离行尾标点，**永不修改库内原文**。

---

### 3.7 翻译升级（`core/translator.py`）与服务/流水线接线（`task_modes.py` & `service.py`）

1. **`translator.py`**：
   - `build_prompt` 支持注入全局专名+补充背景（并入 `$glossary` 与可选参考段）；
   - `translate()` 新增可选参数 `extra_context: str = ""`、`context_hint: str = ""`、`cache: SubtitleCache | None = None`、`json_mode: bool = False`、`mode: str = "standard"`（若 D9 拍板启用 `reflect` 则支持 `mode="reflect"` + `translate_reflect.md`），返回补上 `usage` 与 `warnings`。
2. **`task_modes.py`**：
   - `MODULE_ORDER` 在 `"transcribe"` 后插入 `"subtitle.split"`；
   - `MODULE_SPECS["subtitle.split"] = {"label": "智能断句", "desc": "按语义与词级时间戳重切长短句，优化前降噪。", "requires": ["transcribe"], "manual": False, "params": {"allow_no_words": _select([("skip", "仅含词级时间戳时执行"), ("estimate", "无词级时按字数估算切分")], "skip")}}`；
   - `MODULE_SPECS["subtitle.optimize"]["requires"]` 保持 `["transcribe"]`；
   - `BUILTIN_TASK_MODES` 中的 `refine_sub_summary` 升级为 `["transcribe", "subtitle.split", "subtitle.optimize", "summary.run", "publish.note"]`；
   - 编排器执行 `subtitle.split`：无 `words` 且 `skip` 时正常跳过，有切分结果时自动调用 `service.subtitle_split_apply` 落库并留快照。
3. **`service.py`**：
   - 注册 RPC：`subtitle.split`、`subtitle.split.apply`、`subtitle.split.dismiss`、`subtitle.cache.stats`、`subtitle.cache.clear`（同步把 `subtitle.split` 挂进 `JobManager`）。
   - 解析服务商档位：对 `subtitle.split` / `subtitle.optimize` / `subtitle.translate` 统一用 `resolve_provider_execution` 计算 `concurrency`、`batch_size`、`local_gpu`，当 `local_gpu=True` 时 `self.jobs.submit(..., pool="heavy")`；
   - `subtitle_get` 除现有 `pending_optimize` 外同步补 `pending_split`（结构同源轻量摘要，若已有更晚的 `applied_at` 则不弹）；
   - `subtitle_optimize` 支持 `extra_context` 与 `retry_job_id`（只重跑失败批并与原 job 已有 `changes` 合并）；
   - `subtitle_translate` 支持 `extra_context`（及若 D9 启用则支持 `mode`）；
   - `subtitle_export` 新增可选参数 `strip_punctuation: bool = False`；
   - `llm_test` 在返回 JSON 中附上 `reasoning_tokens`、`thinking_protocol`、`thinking_fallback` 与 `warning`（若配了关思考仍产生 `reasoning_tokens > 0`）。

---

## 四、阶段 1 后受控实测检查点（D9，≤3 次真实调用）

1. **预算预估（遵循 `AGENTS.md` 第六节）**：
   - **调用 1（`magpie` 非思考模型摸底）**：从库里 `pj_0c24bce5cf5c` 抽 15 段字幕（~300 字），用新 `ChatClient` 对候选模型（如 `workbuddy/glm-5.3-flash`、`trae-cn/qwen3.8-flash-max`）发 1 次最小优化请求，读取 `usage_summary()`（耗时、`prompt_tokens`、`completion_tokens`、`reasoning_tokens`、`thinking_fallback`）。
   - **调用 2 & 3（标准翻译 vs 反思精译对照）**：同批 15 段字幕（中→英），跑 1 次标准翻译与 1 次反思精译原型，打印两边 `prompt_tokens`、`completion_tokens`、`reasoning_tokens`、耗时（秒）与逐行译文对照表。
2. **产出落点**：探针脚本与 JSON 仅写 `%TEMP%\wb-d9-probe.py` 与 `%TEMP%\wb-d9-result.json`，绝不污染仓库。
3. **停顿拍板**：向用户展示实测读数表，**等待用户拍板「反思精译做不做」后再进入阶段 2**。

---

## 五、分阶段派工指令包（即拷即用 `SubagentContextPacket`）

> 以下每个指令包均可直接由 `lead` 投递给对应子代理；同一 Wave 内的指令包应**在同一个回合并行调用 `invoke_subagent` / `swarm` 发出**。

---

### 阶段 1 · Wave 1A（以下 2 个子代理并发启动）

#### 包 1A-1：`agent-1a-config-llm`（Role: `"Config & LLM Client Engineer"`）

```markdown
### 任务目标（Stage 1 · Wave 1A · agent-1a-config-llm）
完成 VideoWorkbench 服务商执行档位配置扩展（`config.py`）、`ChatClient` 关思考/400 自动降级/`reasoning_tokens`/本地空 key 适配（`infra/llm.py`）、并发调度器上限放宽至 32（`subtitle_concurrency.py`），并同步更新对应单测与契约锁。

### 独占可写文件（Allowed Write Scope，严禁越界）
1. `video_workbench/config.py`
2. `video_workbench/infra/llm.py`
3. `video_workbench/core/subtitle_concurrency.py`
4. `tests/wb/test_config.py`
5. `tests/wb/test_config_shared.py`
6. `tests/wb/test_llm_chat.py`
7. `tests/wb/test_llm_thinking_key_survives.py`

### 严禁事项（Non-Goals & Hard Red Lines）
- 严禁修改 `bili_scribe/`、`video_workbench/infra/db.py`、`video_workbench/app/jobs.py`、`video_workbench/app/service.py` 或任何前端文件。
- 严禁让新增配置键进入 `config.yaml`（必须仅通过 `workbench.json` sidecar 持久化，`test_config_shared.py` 必须全绿）。
- 严禁删除 `LlmConfig.thinking` 或破坏 `test_llm_thinking_key_survives.py`（`SECTIONS` 绝不出现 `llm.thinking`）。
- 对大文件 `config.py` / `llm.py` 只准用局部编辑，严禁全文覆盖重写；严禁执行 `git commit / reset / checkout`。

### 精确实现规格
1. `video_workbench/config.py`：
   - 定义 `PROVIDER_PROFILES = ("cloud_standard", "cloud_high", "local")` 与 `THINKING_PROTOCOLS = ("auto", "enable_thinking", "chat_template", "reasoning_effort", "reasoning_budget")`。
   - `LlmProviderConfig` 新增带默认值的字段：`profile: str = "cloud_standard"`、`thinking_protocol: str = "auto"`、`concurrency: int = 0`、`optimize_batch_size: int = 0`、`translate_batch_size: int = 0`、`json_mode: bool = False`、`local_gpu: bool | None = None`。
   - 实现 `resolve_provider_execution(provider: Any, subtitle_cfg: Any = None) -> dict[str, Any]`，返回 `{"profile", "thinking_protocol", "concurrency", "optimize_batch_size", "translate_batch_size", "json_mode", "allow_empty_key", "local_gpu"}`：
     - `allow_empty_key = (profile == "local")`；`local_gpu = (profile == "local") if provider.local_gpu is None else bool(provider.local_gpu)`；
     - `concurrency`：`0` 时 `local->1`, `cloud_high->12`, `cloud_standard->clamp(1,32,subtitle_cfg.concurrency or 3)`；显式值 clamp `1..32`；
     - `optimize_batch_size`：`0` 时 `local->15`, 云端 `25`；`translate_batch_size`：`0` 时 `local->8`, 云端 `10`。
   - `LlmTasksConfig` 新增 `split: str = ""`；`resolve_task_model(llm, task="")` 当 `task=="split"` 且 `tasks.split` 为空时先回退 `tasks.refine`，再回退默认服务商+`llm.model`。
   - `SubtitleConfig` 保留 `concurrency: int = 3`（放宽校验 `1..32`），新增：`auto_glossary: bool = True`、`cache_enabled: bool = True`、`cache_ttl_days: int = 7`、`split_max_cjk: int = 22`、`split_max_en: int = 16`、`split_allow_no_words: bool = False`。
   - `public_view()` 计算 `configured` 时，若当前生效服务商 `allow_empty_key=True` 则仅要求 `base_url` 与模型非空，否则仍校验 `api_key` 非空；`validate()` 校验所有新枚举与整数范围。
2. `video_workbench/infra/llm.py`：
   - `ChatClient.__init__` 新增可选关键字参数：`thinking_protocol: str = "auto"`、`allow_empty_key: bool = False`、`default_json_mode: bool = False`、`provider_profile: str = "cloud_standard"`；新增 `self.reasoning_tokens = 0`、`self.thinking_fallback = False`。
   - `configured` 与 `require()` 在 `allow_empty_key=True` 时放行空 `api_key`；`_headers()` 仅在 `self.api_key` 非空时设置 `Authorization`。
   - `from_config` 调 `resolve_provider_execution` 装配上述参数。
   - `chat()` 按 `thinking_protocol` 注入对应字段（`enable_thinking` -> `{"enable_thinking": False}`；`chat_template` -> `{"chat_template_kwargs": {"enable_thinking": False}}`；`reasoning_effort` -> `{"reasoning_effort": "none"}`；`reasoning_budget` -> `{"reasoning_budget_tokens": 0}`）；有效 `json_mode` 时注入 `response_format={"type": "json_object"}`。若带了扩展字段且收到 HTTP 400/422，剥离这些扩展字段原地重试 1 次，成功则置 `self.thinking_fallback = True`。
   - `_account()` 累加 `reasoning_tokens`（读 `usage.completion_tokens_details.reasoning_tokens` 或 `usage.reasoning_tokens`）；新增 `usage_summary()` 与 `thinking_warning(client)`。
3. `video_workbench/core/subtitle_concurrency.py`：`MAX_CONCURRENCY = 32`。
4. 测试：补齐新档位、共享 yaml 隔离、`ChatClient` 五种关思考协议 + 400 降级 + `reasoning_tokens` 统计 + 本地空 `api_key` 放行单测。

### 必跑自检命令（返回时贴出原文与完整输出）
- `$env:PYTHONIOENCODING="utf-8"; $env:PATH="C:\Program Files\Git\cmd;$env:PATH"`
- `.venv/Scripts/python.exe -m pytest tests/wb/test_config.py tests/wb/test_config_shared.py tests/wb/test_llm_chat.py tests/wb/test_llm_models.py tests/wb/test_llm_thinking_key_survives.py -q`
- `.venv/Scripts/ruff.exe check video_workbench/config.py video_workbench/infra/llm.py video_workbench/core/subtitle_concurrency.py tests/wb/test_config.py tests/wb/test_config_shared.py tests/wb/test_llm_chat.py tests/wb/test_llm_thinking_key_survives.py`
- `.venv/Scripts/ruff.exe format --check --diff video_workbench/config.py video_workbench/infra/llm.py video_workbench/core/subtitle_concurrency.py tests/wb/test_config.py tests/wb/test_config_shared.py tests/wb/test_llm_chat.py tests/wb/test_llm_thinking_key_survives.py`
- `git diff --numstat`
```

---

#### 包 1A-2：`agent-1b-pool-cache-context`（Role: `"Job Pool, Cache & Glossary Engineer"`）

```markdown
### 任务目标（Stage 1 · Wave 1A · agent-1b-pool-cache-context）
为 `JobManager.submit` 增加单任务动态并发池覆盖能力（支持本地 GPU 任务动态并入 `heavy` 池），并新建批次级本地磁盘缓存 `infra/subtitle_cache.py` 与前置全局专名提取模块 `core/subtitle_context.py`，附完整单元测试。

### 独占可写文件（Allowed Write Scope，严禁越界）
1. `video_workbench/app/jobs.py`
2. `video_workbench/infra/subtitle_cache.py`（新建）
3. `video_workbench/core/subtitle_context.py`（新建）
4. `video_workbench/resources/prompts/subtitle_glossary.md`（新建）
5. `tests/wb/test_job_pool.py`
6. `tests/wb/test_subtitle_cache_context.py`（新建）

### 严禁事项（Non-Goals & Hard Red Lines）
- 严禁修改 `config.py`、`infra/llm.py`、`infra/db.py`、`app/service.py` 或任何其他文件。
- 不得破坏 `test_job_pool.py` 中现有全部静态池并发/取消/异常释放测试。
- 缓存与上下文模块遇到 IO 异常或模型坏输出必须安全降级（返回未命中或空提取），绝不能让调用方崩溃。
- 严禁执行 `git commit / reset / checkout`。

### 精确实现规格
1. `video_workbench/app/jobs.py`：
   - `submit(self, job_type: str, project_id: str | None = None, payload: dict[str, Any] | None = None, *, pool: str | None = None) -> dict[str, Any]`：
     - `pool is None` 时保持沿用 `self._pools.get(job_type)`；
     - `pool == ""` 时显式不使用池；
     - `pool` 非空且在 `self._pool_limits` 中时本次使用该动态池，未知池名安全忽略回退为无池；
     - 将 `effective_pool` 传给 `_run(..., pool_name: str | None = None)`（默认 `None` 时仍从 `self._pools.get(job_type)` 取以兼容旧单测）。
2. `video_workbench/infra/subtitle_cache.py`：
   - 类 `SubtitleCache(root: str | os.PathLike[str], *, ttl_days: int = 7, enabled: bool = True)`：
     - 落盘目录 `Path(root) / "subtitle-ai" / <namespace> / "<sha256>.json"`；
     - `make_key(namespace, *, model, prompt_hash, payload) -> str`；
     - `get(namespace, key) -> Any | None`（检查 `expires_at`，过期自动删除并返回 `None`）；
     - `set(namespace, key, data, *, model: str = "") -> None`（`.tmp` + `os.replace` 原子写）；
     - `stats() -> {"files": int, "bytes": int, "expired": int}`；`clear() -> {"removed": int, "freed_bytes": int}`；`prune_expired() -> int`。
3. `video_workbench/core/subtitle_context.py` + `video_workbench/resources/prompts/subtitle_glossary.md`：
   - `fingerprint_segments(segments)`：对段文本列表做稳定 `sha256`；
   - `sample_segments_text(segments, max_chars=2800)`：等距均匀抽样代表性片段；
   - `extract_context(segments, client, *, title="", description="", summary_hint="", glossary=None, extra_context="", cache=None, auto_glossary=True) -> dict[str, Any]`：
     - `auto_glossary=True` 且 `client` 已配置时，按指纹查 `cache` 命名空间 `"context"`，命中则直接复用（0 次模型调用）；未命中则发 1 次 `client.chat` 提取 `{"domain", "tone", "terms": [{"term", "aliases", "translation"}]}` 并解析容错（可用 `jsonfix`）写入缓存；任何错误静默降级不抛异常；
     - 返回 `{"domain", "tone", "terms", "raw_glossary", "fingerprint", "from_cache", "calls"}`；
   - `format_reference_block(ctx, *, extra_context="", glossary_pairs=None) -> str`：格式成简洁 `<reference>` 文本供断句/优化/翻译共享注入。
4. 测试：补齐 `test_job_pool.py` 动态池覆盖（含 `heavy` 互斥与 `pool=""` 跳过池）及 `test_subtitle_cache_context.py`（TTL 过期、原子读写、stats/clear、跨调用命中共享缓存、坏 JSON 降级）。

### 必跑自检命令（返回时贴出原文与完整输出）
- `$env:PYTHONIOENCODING="utf-8"; $env:PATH="C:\Program Files\Git\cmd;$env:PATH"`
- `.venv/Scripts/python.exe -m pytest tests/wb/test_job_pool.py tests/wb/test_subtitle_cache_context.py -q`
- `.venv/Scripts/ruff.exe check video_workbench/app/jobs.py video_workbench/infra/subtitle_cache.py video_workbench/core/subtitle_context.py tests/wb/test_job_pool.py tests/wb/test_subtitle_cache_context.py`
- `.venv/Scripts/ruff.exe format --check --diff video_workbench/app/jobs.py video_workbench/infra/subtitle_cache.py video_workbench/core/subtitle_context.py tests/wb/test_job_pool.py tests/wb/test_subtitle_cache_context.py`
- `git diff --numstat`
```

> **阶段 1 收口动作（`lead`）**：两路均返回 `DONE` → `lead` 先 `git add` 3 个新建文件 → 派 `spec-and-quality-reviewer` 审查 → 向用户展示测试与 ruff 原始回显 → 获用户确认后执行 `git commit -m "feat(subtitle-ai): 搭建服务商执行档位、关思考兼容、动态显存池与缓存专名底座" -- docs/decisions-subtitle-ai-v2.md docs/plan-subtitle-ai-v2.md video_workbench/config.py video_workbench/infra/llm.py video_workbench/core/subtitle_concurrency.py video_workbench/app/jobs.py video_workbench/infra/subtitle_cache.py video_workbench/core/subtitle_context.py video_workbench/resources/prompts/subtitle_glossary.md tests/wb/test_config.py tests/wb/test_config_shared.py tests/wb/test_llm_chat.py tests/wb/test_llm_thinking_key_survives.py tests/wb/test_job_pool.py tests/wb/test_subtitle_cache_context.py`。

---

### 实测检查点 D9（单子代理 `agent-d9-probe` 执行）

#### 包 D9：`agent-d9-probe`（Role: `"Controlled Model & Reflect Probe"`）

```markdown
### 任务目标（Checkpoint D9 · agent-d9-probe）
遵循 `AGENTS.md` 真实模型调用预算闸（**严格 ≤3 次真实模型调用**），在 `%TEMP%` 写入临时探针脚本实测两个关键决策数据：
1. 本机 `magpie` 现配候选非思考模型（如 `workbuddy/glm-5.3-flash`、`trae-cn/qwen3.8-flash-max`）在 15 段真实字幕优化任务上的 `reasoning_tokens`、耗时与 JSON 合规率；
2. 同一批 15 段真实字幕（从 `~/.bili-scribe/bili-scribe.db` 的 `pj_0c24bce5cf5c` 抽取）跑「标准翻译 vs 反思精译」的真实 `prompt_tokens`、`completion_tokens`、`reasoning_tokens`、耗时与译文对比。

### 独占可写文件与硬红线
- **严禁修改仓库内任何文件**！脚本只准写 `%TEMP%\wb-d9-probe.py`，结果落 `%TEMP%\wb-d9-result.json`。
- 真实模型调用次数严格 **≤ 3 次**，起跑前在输出中写出预估（模型名 × 调用次数 × 约 1000 tokens/次）。
- 用 `.venv/Scripts/python.exe` 驱动新版 `ChatClient` 执行。

### 返回格式
完整返回 `%TEMP%\wb-d9-result.json` 的真实指标对照表与逐行译文样本对比，交 `lead` 转呈用户拍板「是否将反思精译纳入阶段 2」。
```

---

### 阶段 2 · Wave 2A（以下 3 个子代理并发启动）

#### 包 2A-1：`agent-2a-split`（Role: `"Subtitle Split Engineer"`）

```markdown
### 任务目标（Stage 2 · Wave 2A · agent-2a-split）
新建独立智能断句模块 `video_workbench/core/subtitle_split.py` 与提示词 `prompts/subtitle_split.md`，实现词级多字 token 字符展开与精准回溯对齐、静音块切分、`<br>` 反馈 Loop、规则降级及无 `words` 分流逻辑。

### 独占可写文件（Allowed Write Scope，严禁越界）
1. `video_workbench/core/subtitle_split.py`（新建）
2. `video_workbench/resources/prompts/subtitle_split.md`（新建）
3. `tests/wb/test_subtitle_split.py`（新建）

### 严禁事项
- 严禁修改 `config.py`、`llm.py`、`subtitle_llm.py`、`translator.py`、`service.py` 或任何已有文件；严禁 `git commit`。

### 精确实现规格
严格按本文第 3.5 节实现：
1. `split_subtitles(segments, client, *, max_cjk=22, max_en=16, allow_no_words=False, context_hint="", concurrency=3, chunk_chars=500, cache=None, cancel=None, on_progress=None, on_log=None) -> dict[str, Any]`。
2. 无 `words` 且 `not allow_no_words`：直接返回 `skipped=True, reason="no_word_timestamps"`。
3. 无 `words` 且 `allow_no_words=True`：先按字符比例均匀生成虚拟 `words` 并置 `estimated_timestamps=True`。
4. 有 `words` 字符展开：`CharUnit(char, start_ms, end_ms, word_idx, is_word_start, is_word_end)` 正确均分多字中文 token，按 ~500 字在 `±30` 词内找最大时间间隙切块。
5. 并发调用 `run_batches_concurrently` 发纯文本让 LLM 插 `<br>`（`temperature=0.1`，接入 `SubtitleCache("split", ...)`）；`MAX_STEPS=2` Agent Loop（`SequenceMatcher >= 0.96` + 单段 CJK<=`max_cjk` / EN<=`max_en` 词校验，失败喂 diff 与超长明细给模型修）；回溯字符流精确还原 `start_ms` / `end_ms` 与新 `words` 子集；2 轮仍失败的块走规则降级（500ms 停顿 + 连词标点 + 硬切）。
6. 统计并返回 `before_count`、`after_count`、`long_before`、`long_after`、`samples`（前 10 条改动对照）、`usage`、`warnings`。
7. 在 `tests/wb/test_subtitle_split.py` 中覆盖：多字中文 token 对齐边界、无 `words` 跳过 vs 估算分流、`<br>` 反馈 Loop 纠偏、规则降级、缓存命中、取消与 `usage` 汇总。

### 必跑自检命令
- `$env:PYTHONIOENCODING="utf-8"`
- `.venv/Scripts/python.exe -m pytest tests/wb/test_subtitle_split.py -q`
- `.venv/Scripts/ruff.exe check video_workbench/core/subtitle_split.py tests/wb/test_subtitle_split.py`
- `.venv/Scripts/ruff.exe format --check --diff video_workbench/core/subtitle_split.py tests/wb/test_subtitle_split.py`
```

---

#### 包 2A-2：`agent-2b-optimize-export`（Role: `"Subtitle Optimizer & Export Punctuation Engineer"`）

```markdown
### 任务目标（Stage 2 · Wave 2A · agent-2b-optimize-export）
将 `subtitle_llm.py` 与 `prompts/subtitle_optimize.md` 升级为 1 对 1 纯文本纠错（去时间戳与去合并、注入参考上下文、`SequenceMatcher` 相似度防改写、定向反馈 Loop + 二分拆批、批次缓存、失败批重试支持、保持旧 `kind="merge"` 100% 兼容），并在 `subtitles.py` 新增导出层 `strip_trailing_punctuation()`。

### 独占可写文件（Allowed Write Scope，严禁越界）
1. `video_workbench/core/subtitle_llm.py`
2. `video_workbench/resources/prompts/subtitle_optimize.md`
3. `video_workbench/core/subtitles.py`
4. `tests/wb/test_subtitle_llm.py`

### 严禁事项
- 严禁修改 `subtitle_split.py`、`translator.py`、`service.py` 或任何其他文件；严禁破坏 `apply_changes` 对旧 `after == ""`（`kind="merge"`）合并逻辑的兼容；严禁在 `subtitles.py` 里改写存储段（去标点仅作纯函数给导出格式化使用）。严禁 `git commit`。

### 精确实现规格
严格按本文第 3.6 节实现：
1. `prompts/subtitle_optimize.md` 与 `subtitle_llm.build_prompt`：去掉 `[start_ms-end_ms]` 与合并置空规则，改为纯 `{id: text}` JSON 映射输入与 1 对 1 输出，支持注入 `<reference>`；默认 `DEFAULT_BATCH = 25`。
2. `check_batch(before, after)`：严格 `id` 一致、无换行、`MAX_CHARS=240`、`MAX_GROWTH=2.0`、`MIN_RATIO=0.25`，新增逐条 `difflib.SequenceMatcher` 相似度校验（`len(old_clean)<=10` 要求 `>=0.30`，其余 `>=0.70`）。
3. `_run_group`：校验不通过或坏 JSON 先走最多 2 轮定向反馈 Loop（把缺失 ID 与低相似度 `Original → Optimized` 喂回模型定向修）；仍失败走 1 层二分拆批；全败严格保留原文记进 `failed`。
4. `optimize()` 支持 `reference`、`cache`、`retry_segments`、`json_mode` 传参，返回附带 `usage` 与 `warnings`；保留 `apply_changes()` 对 `""` 合并段向后兼容。
5. `subtitles.py`：新增 `strip_trailing_punctuation(text)`（仅剥离行尾 `，。、；：,;:`，保留问号/感叹号/省略号/引号与小数点）；`format_ass` 与 `format_vtt` 支持 `strip_punctuation: bool = False`。
6. `tests/wb/test_subtitle_llm.py`：更新 Prompt/相似度/反馈 Loop/缓存/去标点单测，同时保留一条显式断言验证旧 `kind="merge"` 变更仍能正确 `apply_changes`。

### 必跑自检命令
- `$env:PYTHONIOENCODING="utf-8"`
- `.venv/Scripts/python.exe -m pytest tests/wb/test_subtitle_llm.py tests/wb/test_subtitle_qc.py tests/wb/test_subtitle_window.py -q`
- `.venv/Scripts/ruff.exe check video_workbench/core/subtitle_llm.py video_workbench/core/subtitles.py tests/wb/test_subtitle_llm.py`
- `.venv/Scripts/ruff.exe format --check --diff video_workbench/core/subtitle_llm.py video_workbench/core/subtitles.py tests/wb/test_subtitle_llm.py`
```

---

#### 包 2A-3：`agent-2c-translate`（Role: `"Subtitle Translator Engineer"`）

```markdown
### 任务目标（Stage 2 · Wave 2A · agent-2c-translate）
升级 `translator.py` 与 `prompts/translate.md`，接入共享全局专名上下文、单次补充背景、批次磁盘缓存、`json_mode` 与 `usage` / `reasoning_tokens` 软告警透传（是否增加 `mode="reflect"` 与 `prompts/translate_reflect.md` 按 `lead` 根据 D9 实测结果补充的指令执行）。

### 独占可写文件（Allowed Write Scope，严禁越界）
1. `video_workbench/core/translator.py`
2. `video_workbench/resources/prompts/translate.md`
3. `tests/wb/test_translator.py`
*(仅当 `lead` 明确告知 D9 启用反思精译时，可新增 `video_workbench/resources/prompts/translate_reflect.md`)*

### 严禁事项
- 严禁修改 `subtitle_split.py`、`subtitle_llm.py`、`subtitles.py`、`service.py`；严禁破坏 `±2` 只读上下文、`by_id` 越界过滤、`apply_glossary` 长度降序强制替换与 `retry_ids` 契约；严禁 `git commit`。

### 精确实现规格
严格按本文第 3.7 节实现：
1. `build_prompt` 与 `translate.md` 支持注入共享参考段 `$reference`（包含领域口吻、全局提取专名与单次补充背景）。
2. `translate()` 新增可选参数：`context_hint: str = ""`、`extra_context: str = ""`、`cache: Any = None`、`json_mode: bool = False`、`mode: str = "standard"`。
3. 接入 `SubtitleCache("translate", ...)` 按批缓存，仍保留单批失效时二分拆批抢救与按 `retry_ids` 重试语义；返回结果增加 `usage` 与 `warnings`。
4. 在 `tests/wb/test_translator.py` 中新增参考上下文注入、批次缓存命中、思考告警透传（及若启用 `reflect` 时的模式校验）测试。

### 必跑自检命令
- `$env:PYTHONIOENCODING="utf-8"`
- `.venv/Scripts/python.exe -m pytest tests/wb/test_translator.py -q`
- `.venv/Scripts/ruff.exe check video_workbench/core/translator.py tests/wb/test_translator.py`
- `.venv/Scripts/ruff.exe format --check --diff video_workbench/core/translator.py tests/wb/test_translator.py`
```

---

### 阶段 2 · Wave 2B（等 Wave 2A 三路均 `DONE` 后启动）

#### 包 2B：`agent-2d-service-pipeline`（Role: `"Service RPC & Pipeline Wiring Engineer"`）

```markdown
### 任务目标（Stage 2 · Wave 2B · agent-2d-service-pipeline）
在 `task_modes.py` 与 `service.py` 中完成 `subtitle.split`、新版 `subtitle.optimize` / `subtitle.translate`、共享 `subtitle_context`、批次缓存清理 RPC、服务商档位并发/批大小解析、`local_gpu` 动态 `pool="heavy"`、导出可选去行尾标点以及 `llm.test` 思考 token 回传的全部接线，并完成集成回归测试。

### 独占可写文件（Allowed Write Scope，严禁越界）
1. `video_workbench/core/task_modes.py`
2. `video_workbench/app/service.py`
3. `tests/wb/test_service_translate.py`
4. `tests/wb/test_subtitle_export_rpc.py`
5. `tests/wb/test_task_modes.py`
6. `video_workbench/app/errors.py`（补登记 `CACHE_ERROR`：本阶段缓存统计/清理 RPC 使用该码，而 `ERROR_CODES` 从未登记，`tests/wb/test_errors.py::test_source_codes_are_all_registered` 现读红）
7. `tests/wb/test_service_optimize.py`（只修夹具：既有桩未计入共享专名抽取那次 `chat` 调用、`fake_submit` 未接受 `pool=`；不改任何既有断言）

### 严禁事项
- 严禁修改 Wave 2A 已落地的 `core/subtitle_*.py`、`translator.py`、`config.py`、`jobs.py` 或任何前端文件；严禁破坏 `subtitle.optimize` 只依赖 `transcribe` 的向后兼容；对 `service.py` / `task_modes.py` 只准局部 `edit`；严禁 `git commit`。

### 精确实现规格
严格按本文第 3.7–3.8 节实现：
1. `task_modes.py`：`MODULE_ORDER` 在 `transcribe` 后加 `"subtitle.split"`；`MODULE_SPECS` 加 `subtitle.split`（`requires=["transcribe"]`, `params={"allow_no_words": ...}`）；`refine_sub_summary` 升级为 `transcribe → subtitle.split → subtitle.optimize → summary.run → publish.note`；编排器跑 `subtitle.split` 时若 `skipped=True` 正常放行，若产出结果自动调用 `service.subtitle_split_apply` 落库。
2. `service.py`：
   - 注册 `subtitle.split`、`subtitle.split.apply`、`subtitle.split.dismiss`、`subtitle.cache.stats`、`subtitle.cache.clear`，并在 `JobManager` 注册 `subtitle.split` handler（`limit=1`）；
   - `subtitle_get` 同步返回 `pending_split`（结构与 `pending_optimize` 同源）；
   - 提交 `subtitle.split` / `subtitle.optimize` / `subtitle.translate` 时按解析出的服务商执行档位自动填 `concurrency`、`batch_size`、`json_mode`，若 `local_gpu=True` 传 `pool="heavy"`；
   - 三步任务均接入 `SubtitleCache` 与共享 `subtitle_context.extract_context`；`subtitle.optimize` 支持 `extra_context` 与 `retry_job_id`（合并旧成功 `changes` 并仅重跑失败批）；
   - `subtitle_export` 支持 `strip_punctuation: bool = False`（应用到 SRT/VTT/ASS 输出）；
   - `llm_test` 回传 `reasoning_tokens`、`thinking_protocol`、`thinking_fallback` 与 `warning`。
3. 补齐并跑通 `test_service_translate.py`、`test_subtitle_export_rpc.py`、`test_task_modes.py` 新增集成用例（含旧 `kind="merge"` 恢复应用端到端测试）。

### 必跑自检命令
- `$env:PYTHONIOENCODING="utf-8"; $env:PATH="C:\Program Files\Git\cmd;$env:PATH"`
- `.venv/Scripts/python.exe -m pytest tests/wb/test_service_translate.py tests/wb/test_subtitle_export_rpc.py tests/wb/test_task_modes.py tests/wb/test_summary_drift.py tests/wb/test_subtitle_rpc.py tests/wb/test_service_optimize.py tests/wb/test_errors.py -q`
- `.venv/Scripts/ruff.exe check video_workbench/core/task_modes.py video_workbench/app/service.py tests/wb/test_service_translate.py tests/wb/test_subtitle_export_rpc.py tests/wb/test_task_modes.py`
- `.venv/Scripts/ruff.exe format --check --diff video_workbench/core/task_modes.py video_workbench/app/service.py tests/wb/test_service_translate.py tests/wb/test_subtitle_export_rpc.py tests/wb/test_task_modes.py`
- `git diff --numstat`
```

> **阶段 2 收口动作（`lead`）**：Wave 2B 返回 `DONE` → `lead` `git add` 新文件 → `spec-and-quality-reviewer` 审查 → 向用户汇报阶段 2 证据并等待确认 → 获确认后显式 `-- <paths>` commit。

---

### 阶段 3 · Wave 3A（以下 3 个前端子代理并发启动）

#### 包 3A-1：`agent-3a-settings-ui`（Role: `"Settings & Job Map UI Engineer"`）

```markdown
### 任务目标（Stage 3 · Wave 3A · agent-3a-settings-ui）
更新 `settings.js`（服务商卡片运行档位下拉 + 折叠高级区、任务模型加 `split`、字幕新开关与缓存清空）及 `app.js`（任务中文名加 `subtitle.split`）。

### 独占可写文件（Allowed Write Scope，严禁越界）
1. `video_workbench/web/js/pages/settings.js`
2. `video_workbench/web/js/app.js`

### 严禁事项（红线）
- **严禁向 `SECTIONS` 的 `llm` 字段表加 `llm.thinking`，严禁在页面渲染 `"深度思考"` label**（必撞 `test_llm_thinking_key_survives.py`）！服务商卡片内的关思考下拉在 `renderProviders` 中独立渲染，label 写 `"关思考协议"`。
- 严禁触碰 `subtitles.js`、`newtask.js`、`mock.js`、`app.css`、`tokens.css` 或任何 `.py` / `tests/**` 文件；只准局部 `edit`。
- 遵循 `DESIGN.md`：无 emoji、不手画 SVG、单层平铺、最多 4 种字号且 ≥12px；严禁 `git commit`。

### 精确实现规格
1. `app.js`：`JOB_TYPE_LABELS` 新增 `"subtitle.split": "智能断句"`（`jobBucket` 自动归 `"subtitle"`）。
2. `settings.js`：
   - `renderProviders` 每张服务商卡片新增「运行档位」select（`cloud_standard` 云端标准 / `cloud_high` 云端高并发 / `local` 本地模型），选 `local` 时自动预填推荐值（并发 1 / 关思考提示 / 允许空密钥说明 / `local_gpu=true`），卡片底部放可折叠 `<details>` 高级区露出 `thinking_protocol`、`concurrency`、`optimize_batch_size`、`translate_batch_size`、`json_mode`、`local_gpu`；测试连接回显 `reasoning_tokens` 警告（若有）；
   - `taskmap` 增加 `split: "智能断句（留空跟随字幕优化）"`；
   - `subtitle` 分区补充 `subtitle.auto_glossary`、`subtitle.cache_enabled`、`subtitle.split_max_cjk`、`subtitle.split_max_en`、`subtitle.split_allow_no_words` 与字幕缓存 `subtitle.cache.stats` / `subtitle.cache.clear` 操作行；保留 `subtitle.concurrency` 并更新提示为「默认兜底（优先使用服务商档位设置）」。

### 必跑自检命令
- `node -c video_workbench/web/js/pages/settings.js`
- `node -c video_workbench/web/js/app.js`
- `git diff --numstat`
```

---

#### 包 3A-2：`agent-3b-subtitles-ui`（Role: `"Subtitles & NewTask UI Engineer"`）

```markdown
### 任务目标（Stage 3 · Wave 3A · agent-3b-subtitles-ui）
在 `subtitles.js` 落地「智能断句」全闭环 UI、折叠「补充术语/背景」、优化「仅重跑失败批」、导出「去行尾标点」与思考 token 软告警条，并在 `newtask.js` 同步 `subtitle.split` 模块显示。

### 独占可写文件（Allowed Write Scope，严禁越界）
1. `video_workbench/web/js/pages/subtitles.js`
2. `video_workbench/web/js/pages/newtask.js`

### 严禁事项
- 严禁触碰 `settings.js`、`app.js`、`mock.js`、`app.css` 或任何 `.py` / `tests/**`；严禁破坏 `0.3.15` 既有的 `pending_optimize` 分页预览、逐行勾选与 `WB.poll` 轮询器；严禁 emoji 或手画 SVG；严禁 `git commit`。

### 精确实现规格
1. `subtitles.js`：
   - 工具栏在「AI 优化」左侧新增「智能断句」按钮（遵循 `isOptimizeEnabled()`），订阅 `subtitle.split` 与 `pending_split` 恢复；
   - 断句面板：无 `words` 被跳过时给出明确说明 +「本次按字数比例估算切分并重跑」开关按钮；有结果时展示整份统计（原段数 → 新段数、超长段减少数、是否估算时间戳）、前 10 条样本对比、「应用断句（写快照可回滚）」与「忽略」；
   - 优化与翻译面板各自增加默认折叠 `<details>`「补充术语 / 背景说明（仅本次生效）」输入框；
   - 优化预览面板当 `failed_count > 0` 时展示「仅重跑失败批（N 批）」按钮，调用 `subtitle.optimize` 传 `retry_job_id`；
   - 导出面板增加「导出时去除行尾逗号/句号」（默认不勾选，传 `strip_punctuation`）；
   - 当任务 `warnings` 含 `THINKING_NOT_SUPPRESSED` 时在对应面板顶部渲染黄色非阻断提示条。
2. `newtask.js`：在模块编排说明/参数渲染中兼容 `subtitle.split`（`allow_no_words` 下拉）。

### 必跑自检命令
- `node -c video_workbench/web/js/pages/subtitles.js`
- `node -c video_workbench/web/js/pages/newtask.js`
- `git diff --numstat`
```

---

#### 包 3A-3：`agent-3c-mock-css`（Role: `"Mock Backend & Pure Token CSS Engineer"`）

```markdown
### 任务目标（Stage 3 · Wave 3A · agent-3c-mock-css）
补齐 `mock.js` 中所有新增配置字段、服务商档位、`subtitle.split.*` / `subtitle.cache.*` RPC 与 `task_modes` 同步，并在 `app.css` 中编写新组件纯 token 样式。

### 独占可写文件（Allowed Write Scope，严禁越界）
1. `video_workbench/web/js/mock.js`
2. `video_workbench/web/css/app.css`

### 严禁事项
- 严禁修改 `tokens.css`、其他 `.js` 文件或 `.py` / `tests/**`；`app.css` 中严禁出现任何 `#RRGGBB` / `rgb()` / `rgba()`；**严禁从 `mock.js` 删除 `llm.thinking` 键**（`test_llm_thinking_key_survives.py` 必守）；严禁 `git commit`。

### 精确实现规格
1. `mock.js`：
   - 给默认服务商补齐 `profile / thinking_protocol / concurrency / optimize_batch_size / translate_batch_size / json_mode / local_gpu`，`tasks` 补 `split: ""`，`subtitle` 补 `auto_glossary / cache_enabled / cache_ttl_days / split_max_cjk / split_max_en / split_allow_no_words`；
   - 实现 `subtitle.split`、`subtitle.split.apply`、`subtitle.split.dismiss`、`subtitle.cache.stats`、`subtitle.cache.clear`、`subtitle.optimize`（支持 `retry_job_id`）及 `llm.test` 返回 `reasoning_tokens`；`task_mode.list` 的 `refine_sub_summary` 同步包含 `subtitle.split`。
2. `app.css`：
   - 仅使用 `tokens.css` 语义变量补齐服务商档位折叠区、断句样本对比卡片、思考 token 软告警条与折叠补充术语区的样式，适配 1440px 与 1100px 窄态不横向溢出。

### 必跑自检命令
- `node -c video_workbench/web/js/mock.js`
- `$env:PYTHONIOENCODING="utf-8"; .venv/Scripts/python.exe scripts/check_colors.py`
- `git diff --numstat`
```

---

### 阶段 3 · Wave 3B（等 Wave 3A 三路均 `DONE` 后启动）

#### 包 3B：`agent-3d-parity-qa`（Role: `"Frontend Parity & E2E Visual QA"`）

```markdown
### 任务目标（Stage 3 · Wave 3B · agent-3d-parity-qa）
同步 `tests/wb/frontend_test.js` 契约用例，新建 Playwright 真后端端到端验收测试 `tests/wb/test_subtitle_ai_v2_ui.py`，更新 `scripts/shoot_wb.py` 生成双皮肤（`ark` / `exhibition`）× 双尺寸（1440×900 / 1100×720）截图，并跑通全量离线测试。

### 独占可写文件（Allowed Write Scope，严禁越界）
1. `tests/wb/frontend_test.js`
2. `tests/wb/test_subtitle_ai_v2_ui.py`（新建）
3. `scripts/shoot_wb.py`

### 严禁事项（红线）
- **严禁修改 `video_workbench/**` 下任何产品代码**！如发现真缺陷，立刻停手返回 `BLOCKED` + 复现证据，由 `lead` 派回给对应 Wave 3A/2 子代理修复。
- 牙齿验红只准在 `%TEMP%` 临时副本做；严禁删除既有测试；严禁 `git commit`。

### 验收与输出要求
1. `frontend_test.js` 新增覆盖：服务商运行档位切换、折叠高级区与 `llm.tasks.split`、智能断句预览/无 `words` 提示/应用回滚、折叠补充术语、失败批重跑、导出去标点勾选与思考告警条。
2. `test_subtitle_ai_v2_ui.py` + `shoot_wb.py`：真后端 Chromium 跑通设置页服务商档位与字幕页断句/优化/导出面板，输出双皮肤双尺寸截图至 `build/shots/subtitle-ai-v2/`，控制台 `errors == []`。
3. 跑全量门禁并贴出每条命令的完整原始输出：
   - `$env:PYTHONIOENCODING="utf-8"; $env:PATH="C:\Program Files\Git\cmd;$env:PATH"`
   - `.venv/Scripts/python.exe scripts/check_colors.py`
   - `npm run test:wb`
   - `.venv/Scripts/python.exe -m pytest tests/wb -q`
   - `.venv/Scripts/ruff.exe check video_workbench tests/wb scripts`
   - `.venv/Scripts/ruff.exe format --check --diff video_workbench tests/wb scripts`
```

---

### 通用只读审查模板：`spec-and-quality-reviewer`（Role: `"Spec, Quality & De-Slop Reviewer"`）

```markdown
### 任务目标（Read-Only Review · Stage N）
仅做只读代码与证据审查，**严禁修改任何文件、严禁执行写盘命令**。

### 核查清单
1. **Spec Compliance**：对照 `docs/decisions-subtitle-ai-v2.md`（D0–D10）与 `docs/plan-subtitle-ai-v2.md` 第 3 节，逐条核查本阶段 `git diff` 是否漏项、越界改了禁区文件或违反既有契约锁（`test_llm_thinking_key_survives.py`、`test_config_shared.py`、旧 `kind="merge"` 兼容、字节锁路径）。
2. **Code Quality**：检查有无重复逻辑、冗余嵌套、未处理异常或绕过既有 helper 的重复造轮子；核查 `git diff --numstat` 确认大文件未被意外截断。
3. **De-Slop & 证据链**（阶段 3 必查）：逐张读取 `build/shots/subtitle-ai-v2/` 截图，按 `DESIGN.md` 核查无 emoji/无手画 SVG/无渐变发光/单层卡片/字号≤4 种且≥12px/1100px 无横向溢出/0 console error；核实全部测试与 `ruff` 三数均在最后一次编辑之后产出。

### 签发结论
- 全部合格 → 输出 `APPROVED` + 逐项核查表。
- 有缺陷 → 输出 `CHANGES_REQUIRED` + 精确文件路径、符号名与修复要求。
```

---

## 六、阶段 4：`lead` 发版收口（仅在阶段 3 获用户明确确认后执行）

1. 将 `video_workbench/__init__.py` 中 `__version__` 从 `"0.3.15"` 改为 `"0.4.0"`。
2. 跑版本一致性测试与打包冻结验收（遵循 `AGENTS.md` 第五节）：
   ```powershell
   $env:PYTHONIOENCODING="utf-8"
   .venv/Scripts/python.exe -m pytest tests/wb/test_version_owner.py -q
   .venv/Scripts/python.exe scripts/build_wb.py
   .venv/Scripts/python.exe scripts/accept_frozen_package.py
   ```
3. 提交 `0.4.0` 版本号改动并推 GitHub 发 Release（注意代理 `http://127.0.0.1:7897`）：
   ```powershell
   git commit -m "chore(release): 抬版本号 0.3.15 -> 0.4.0" -- video_workbench/__init__.py
   git log --oneline -1
   $env:HTTP_PROXY="http://127.0.0.1:7897"
   $env:HTTPS_PROXY="http://127.0.0.1:7897"
   git tag -a v0.4.0 -m "v0.4.0: 字幕 AI 管线全面升级（执行档位、智能断句、纯纠错优化、共享专名与缓存）"
   git push origin main --tags
   gh release create v0.4.0 dist/VideoWorkbench-0.4.0.zip --title "v0.4.0 字幕 AI 管线全面升级" --notes "..."
   ```
   *(注：zip 实际产出文件名以 `build_wb.py` 输出为准，先核实路径再上传。)*
