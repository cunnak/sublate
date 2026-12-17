# 决策档案：Sublate ASR 多引擎增量架构（Parakeet-TDT + Qwen3-ASR）

> 制定日期：2026-12-15  
> 协作模式：`grill` 三轮对齐（Q1–Q10 全部拍板，4 档深挖）+ 代码与生态一手核验  
> 前置基线：`v1.1.0`（`b992440`，Electron + PyInstaller one-folder 零 GPL Sidecar，`rpc_baseline = 156`）  
> 关联文档：[AGENTS.md](../AGENTS.md) · [decisions-oss-roadmap-phase2.md](decisions-oss-roadmap-phase2.md) · [roadmap/phase-05-post-launch-second-curve.md](roadmap/phase-05-post-launch-second-curve.md) · [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)

---

## D0｜定位校准、现网实查基线与全仓红线

### 0.1 现网架构实况（已核验，施工不得假设为假）

1. **进程隔离已天然成立**：ASR 转录走单任务独立子进程（`video_workbench/core/transcriber.py` 派发 `VideoWorkbenchSidecar.exe --asr-worker <spec>` → `video_workbench/workers/asr_worker.py`），stdout 逐行 JSON 事件，取消靠 `kill_tree`，任务结束即释放全部内存与显存。**不需要在主进程维护常驻模型池或内存互斥管理器**。
2. **Sidecar 与 CUDA 现状**：
   - Sidecar（`video_workbench_sidecar.spec`）为 **Windows x64** 专用 PyInstaller one-folder 构建，已内含 CPU 版 `onnxruntime`（给 Silero VAD 用），**零 PyTorch、零 PyAV（`av`/`av.libs` 已剥离）、零内嵌 CUDA DLL**。
   - `video_workbench/infra/resources.py` 的 `CUDA_WHEELS` 仅按需解压 `nvidia-cublas-cu12` + `nvidia-cudnn-cu12` 到 `models_root/cuda/`（专供 `ctranslate2`），**不含 `cudart64_12.dll` / `cufft`**。
3. **配置与模型下载器现状**：
   - `video_workbench/config.py:TranscribeConfig` 已预留 `engine: str = "faster-whisper"` 字段；默认模型目录 `%APPDATA%/VideoWorkbench/models`。
   - `video_workbench/infra/models.py` 已具备 `huggingface_hub.snapshot_download` 断点续传、国内镜像默认 `hf-mirror.com` / 官方源切换（`transcribe.model_mirror` + `HF_ENDPOINT` 覆盖）、进度估算与取消，但文件完整性校验目前写死为 Whisper 的 `config.json + model.bin + tokenizer/vocabulary`，需下沉到各模型规格。
4. **下游强契约**：
   - `video_workbench/core/subtitle_split.py`（智能断句）与 `video_workbench/core/subtitles.py`（手动切分）强依赖 `words: [{start_ms, end_ms, text, seq}]` 词级时间戳。
   - `video_workbench/core/subtitles.py:qc()` 已覆盖 `empty / negative / too_short / too_long / too_many_chars / overlap / big_gap`。
   - `video_workbench/core/subtitle_context.py` 与 `TranslateConfig.glossary` 的术语表是**转录后**翻译用译名对，未接进转录前热词。

### 0.2 全仓不可触碰红线

- **MIT License / 零 GPL 二进制**：主安装包及所有按需下载的运行时二进制严禁夹带 GPL/AGPL 组件（`libx264`、`libx265` 等），新增依赖与模型权重均须登记入 `THIRD_PARTY_NOTICES.md` 并通过零 GPL 扫描门禁。
- **零 PyTorch 进主包**：严禁把 `torch` / `transformers` / `vLLM` 打进 Sidecar 或安装包。
- **零 TCP 与 CSP 红线**：继续走 Named Pipe RPC，渲染层保持 `connect-src 'none'`，一切网络下载仅在 Python Sidecar 侧发生。
- **锁定资产禁碰**：严禁修改 `bili_scribe/**`、6 份字节锁定提示词 `video_workbench/resources/prompts/*.txt` 及 vendored 锁定文件（`core/summary/{roles,summarizer}.py`、`infra/notecache.py`）。
- **契约与测试纪律**：`tests/wb/rpc_baseline.txt`（现 156 条）仅做向后兼容的 additive 扩展或按规登记；全量 `pytest tests/wb` 单进程独占执行；UI 截图落 `tmp_path` 不落仓库。

---

## D1｜目标范围、平台与发版节奏（Q1 = C, Q3）

1. **三引擎角色分工**：
   - **英文/欧语主力**：`NVIDIA Parakeet-TDT-0.6B-v3`（INT8，覆盖英文 + 24 种欧洲语言，原生标点与词级时间戳）。
   - **中文/混杂/抗 BGM 主力**：`Qwen3-ASR-1.7B`（及可选 `Qwen3-ASR-0.6B` 极速档）+ 伴生 `Qwen3-ForcedAligner-0.6B`（普通话、粤语、方言、中英混杂、带 BGM/歌声视频）。
   - **全语种兜底**：保留现有 `faster-whisper`（`large-v3-turbo` 等）全链路，零回归。
2. **目标平台**：本期**仅锁 Windows x64**（不提前拉入 Phase 5 的 macOS Apple Silicon / `mlx-audio`）。
3. **发版节奏**：目标为 **Parakeet-TDT + Qwen3-ASR 同版齐发**；若 Phase 0 PoC 未通过硬门槛，触发 **D6 止损线**切回分版发布。

---

## D2｜运行时架构与硬件加速分层（Q2, Q5 = A）

1. **Parakeet-TDT-0.6B-v3 运行时**：
   - 走 **`sherpa-onnx`（CPU wheel）纯 ONNX 进 Sidecar**，不替换现网 CPU 版 `onnxruntime`，**锁定纯 CPU 推理**（规避与 `ctranslate2` 的 CUDA DLL 冲突；FastConformer-TDT INT8 在现代 CPU 上已足够快）。
   - 长音频前置 Silero VAD 按静音切大段（规避单次注意力的长尾内存抖动，充分利用长窗减少断句幻觉）。
2. **Whisper 运行时**：
   - 保持 `faster-whisper` + `ctranslate2` + 现有 `models_root/cuda/`（`cublas` + `cudnn`）不变，GPU 失败自动退 CPU 机制零回归。
3. **Qwen3-ASR + Qwen3-ForcedAligner 运行时（由 Phase 0 PoC 二选一）**：
   - **候选 A**：纯 ONNX / GGUF 轻量库或二进制直接集成；
   - **候选 B（重点验证）**：沿用 `cuda_installer.py` / 内置工具思路，**主包保持轻量，按需下载独立预编译轻量原生运行时（如 GGML/C++ `qwen3-asr.cpp` / `audio.cpp` 或 ONNX 独立执行体，区分 CUDA/CPU 构建）到 `models_root/runtimes/`**，由 `asr_worker` 以子进程协议统一调度。
   - **GPU 算力集中分配给 Whisper 与 Qwen3**；若 Qwen3 CUDA 运行时需补 `cudart` 等 DLL，需在 PoC 中显式验证与现有 `models_root/cuda/` 和平共存、绝不破坏 Whisper CUDA 探测。

---

## D3｜模型清单收敛、伴生组件与首启分流（Q6, Q9 = 1B + 2A）

1. **模型清单收敛**：
   - Parakeet **只暴露 `parakeet-tdt-0.6b-v3`**（不暴露 `v2`，控制设置页复杂度）。
   - **`Qwen3-ForcedAligner-0.6B` 作为 Qwen3 的隐式伴生组件**：
     - UI 不暴露单独的 ForcedAligner 下载行；用户下载 `Qwen3-ASR 1.7B` 或 `0.6B` 时自动串联下载、校验并聚合展示总进度与总占用体积。
     - **共享引用计数清理**：`1.7B` 与 `0.6B` 共享同一份本地 `Qwen3-ForcedAligner-0.6B` 目录；卸载其中一个 Qwen3 变体时，仅当**所有 Qwen3 变体均已移除**才删除共享 Aligner，严禁孤儿损坏。
   - 模型存储按引擎分目录：`<models_root>/<engine>/<model_name>`（如 `faster-whisper/`、`parakeet/`、`qwen3-asr/`、`lid/`），兼容既有 `faster-whisper/` 目录不迁移破坏老用户缓存。
   - 各模型/伴生组件在 `ModelSpec` 中自声明必需文件清单、最小字节门槛、仓库来源与国内镜像端点（`hf-mirror` / ModelScope / 官方源），延续断点续传与取消语义。
2. **首启向导按 UI 语言分流（Q6, Q9 = 1B + 2A）**：
   - **中文界面（`zh-CN`）**：统一默认预选 **`Qwen3-ASR 1.7B`**（含伴生 Aligner）；检测到无 NVIDIA GPU 或低显存时，在向导中给出**清晰的纯 CPU 慢速预期提示**（填 Phase 0 PoC 实测 RTF 参考）并提供同屏一键切换 `Qwen3-ASR 0.6B` / `Whisper`。
   - **英文界面（`en-US`）**：默认预选 **`Parakeet-TDT-0.6B-v3`**（同屏保留 Whisper 切换入口）。
   - **英文演示素材闭环（Q9 = 2A）**：为 `en-US` 界面配套一条无版权（MIT/CC0）、体积 **< 1.5 MB** 的**纯英文清晰人声演示素材**（如 `resources/demo/demo_intro_en.mp4`），`app.demo.import` 按当前界面语言或参数选配，确保英文用户在仅下载 Parakeet-v3 时 3 分钟首启闭环 100% 精准无乱码。

---

## D4｜智能路由与多点抽样轻量 LID（Q4 = 1A + 2A, Q8 = A）

1. **手动优先规则**：
   - 用户显式指定引擎时，严格执行该引擎（不私自切换）。
   - 引擎为 `auto` 且用户显式指定语种时，按语种静态路由：
     - 中文 / 粤语 / 中文方言 / 中英混杂 → `Qwen3-ASR`；
     - 英文及 24 种欧洲语言 → `Parakeet-TDT-v3`；
     - 日 / 韩 / 东南亚及其他小语种 → `Whisper`。
2. **已下载引擎池内静默路由（Q4 = 1A）**：
   - 自动路由**仅在本地已下载的引擎集合内决策**，绝不因目标引擎未下载而弹窗阻断转录任务。
   - 目标主力未下载时，按确定性回退链自动降级（如缺 Parakeet 退 Whisper，缺 Qwen3 退 Whisper），并在结果/日志及设置页轻提示“下载专项引擎可提升准确率”。
3. **多点抽样轻量 LID（Q4 = 2A, Q8 = A）**：
   - **零冗余触发条件**：仅当 `engine == "auto"` 且 `language == "auto"` 且**本地已下载 ≥ 2 个不同引擎**时才运行 LID；本地只有 1 个引擎时直接跳过（0 秒额外开销）。
   - **抽样策略**：复用现成 Silero VAD 过滤静音与纯音乐，从全片**前 / 中 / 后 3 处各截取 ~10 秒有效人声**，避开片头 BGM / 英文 intro 误判。
   - **LID 模型**：使用独立轻量 ONNX 模型（`sherpa-onnx` Whisper-tiny encoder INT8 语言识别，约 ~40 MB，纯 CPU 1–2 秒完成，按需在多引擎启用时自动/引导下载）。
   - **聚合决策**：3 段抽样中只要检测到任意中文/粤语信号（涵盖中英混杂场景）即优先路由 `Qwen3-ASR`；全为欧语则路由 `Parakeet-TDT-v3`；置信度低、抽样失败或 LID 未就绪则静默回退默认引擎。

---

## D5｜独立识别热词、词级时间戳归一与字幕 QA 契约（Q6 = 3B, Q7 = 1A + 2A）

1. **独立识别热词（Q6 = 3B）**：
   - 在 `TranscribeConfig` 新增独立字段（如 `hotwords: list[str]` 或规范化词表，设上限防止 prompt 膨胀诱发幻觉），与 `TranslateConfig.glossary` 彻底解耦。
   - 设置页提供全局识别热词配置，[TranscribeDialog.tsx](../desktop/src/pages/subtitle/TranscribeDialog.tsx) 提供本次任务的临时覆盖输入（恪守“弹窗不改全局设置”硬约束）。
   - 各引擎按真实能力消费热词（Qwen3 注入 context/system prompt；Whisper 映射 `initial_prompt`；Parakeet 视 PoC 实测决定是否启用 `modified_beam_search` 热词或声明不支持并在 UI 明示）。
2. **缓存键扩容**：
   - `transcriber.py:cache_key()` 必须纳入 `engine`、`model`、`language`、`vad`、`word_timestamps`、`hotwords_hash`、`aligner_version`（同时确保老项目缺少新字段时平稳失效重算而不崩）。
3. **统一 `WordToken` 归一化与 5 分钟分段对齐（Q7 = 1A）**：
   - 所有引擎输出的 `Segment[]` 与 `WordToken[]` 在 `asr_worker` 内统一归一为 Sublate 既有 `transcript.json` 契约（`start_ms`, `end_ms`, `text`, `words[{start_ms, end_ms, text, seq}]`），统一处理 Parakeet SentencePiece `▁` 与中英混杂空格规范，确保 `subtitle_split.py` 与 `subtitles.py` 零感知差异。
   - Qwen3 对齐严格遵守 **≤ 4.5 分钟 VAD 静音点切片**（留出 5 分钟硬上限安全余量），拼接回全局毫秒时间轴。
   - **未对齐词兜底**：若 `Qwen3-ForcedAligner-0.6B` 对局部词未产出有效时间戳，**在相邻已对齐锚点间线性插值补齐 `words[]`**（保住智能断句不断链），同时在该 segment 上附加可选字段 `qa_flags: ["unaligned_words"]`（旧项目无此字段完全兼容）。
   - `subtitles.py:qc()` 新增对 `qa_flags` 的消费，输出 `warn` 级 `unaligned_words` 项，在前端字幕 QA 面板标黄提示人工复核。
4. **引擎能力驱动的 UI 契约（Q7 = 2A）**：
   - `transcribe.models` 返回值做 additive 扩展，每个引擎/模型携带 `engine`、`components`、`capabilities`（如 `supports_compute_type`、`supports_hotwords`、`supports_vad`、`supports_gpu`、`supported_languages`）。
   - [AsrSettingsSection.tsx](../desktop/src/pages/settings/AsrSettingsSection.tsx) 与 [TranscribeDialog.tsx](../desktop/src/pages/subtitle/TranscribeDialog.tsx) 按当前所选引擎的 `capabilities` **动态禁用/隐藏无效参数并展示明确说明**，杜绝空壳控件。

---

## D6｜Phase 0 PoC 硬门槛、止损退路与分阶段施工路线图（Q10 = B）

### 6.1 Phase 0：Windows x64 隔离 PoC 硬闸门（不动主仓代码）

所有实测先在隔离目录（如 `Temp/asr-poc/`）跑完并出具带命令原文的实测报告，**全部达标后方可将 Qwen3 纳入同版施工**：

| 验收维度 | 硬门槛（Pass 线） |
| :--- | :--- |
| **合规与体量** | Windows x64 零 PyTorch、零 GPL/AGPL 二进制；新增 `sherpa-onnx` CPU wheel 打包净增可控；所有二进制许可证可登记进 `THIRD_PARTY_NOTICES.md` |
| **国内可达性** | Parakeet / Qwen3 / ForcedAligner / LID 权重与运行时在 `hf-mirror` / ModelScope / 可达源均能稳定下载且支持 SHA256 校验 |
| **精度与对齐** | 固定对照集（≥10 分钟英文、≥10 分钟中英混杂、带 BGM/歌声中文）：Parakeet 英文与 Qwen3 中文/混杂/BGM 显著优于 Whisper `large-v3-turbo`；Qwen3 ≤4.5 分钟分段拼接无丢字，词级时间戳可无缝喂通 `subtitle_split.py` |
| **实测速度** | Parakeet INT8 CPU 10 分钟音频 ≤ 90s（RTF ≤ 0.15）；Qwen3 `1.7B` N 卡 RTF ≤ 0.25；Qwen3 `0.6B` 纯 CPU RTF ≤ 0.8；并实测记录 `1.7B` 纯 CPU 真实 RTF 供首启慢速提示使用 |
| **CUDA 共存** | 若 Qwen3 启用 CUDA，实测与现网 `ctranslate2` + `models_root/cuda/` 无 DLL 冲突、不破坏 Whisper GPU 加速与 CPU 自动回退 |

- **止损退路（Q10 = B）**：若 Qwen3 或 `Qwen3-ForcedAligner-0.6B` 在无 PyTorch 方案下未过上述硬门槛，**立即自动切为分版发布**——先交付「Phase 1 抽象层 + Phase 2 Parakeet-TDT-v3 + 独立热词基建 + 动态能力 UI」，Qwen3 单列攻坚，不阻塞主版本交付。

### 6.2 分阶段施工路线图

| 阶段 | 施工内容 | 阶段验收标准 |
| :--- | :--- | :--- |
| **Phase 0：隔离 PoC** | 在 `Temp/asr-poc/` 实测 `sherpa-onnx` Parakeet-v3、轻量 ONNX LID、及 Qwen3+Aligner 候选运行时（A vs B） | 产出实测对照报告，锁死 Qwen3 运行时方案与热词支持矩阵，确认过线或触发 Q10=B |
| **Phase 1：抽象层与地基** | `asr_worker` 抽离 `ASREngine` 接口与统一 `WordToken` 归一化；升级 `infra/models.py`（多引擎、隐式伴生组件与引用计数、`capabilities`）；`transcriber.py` 扩容 `cache_key`；配置新增 `hotwords` | 现有 Whisper 全链路零回归；新增单元测试与全量 `pytest tests/wb` 全绿 |
| **Phase 2：Parakeet-TDT-v3** | 接入 `parakeet-tdt-0.6b-v3`（INT8 CPU + Silero VAD 长段切分 + 词级时间戳与标点归一）；打包集成 `sherpa-onnx` CPU wheel；新增 `<1.5 MB` 纯英文演示素材 | 10 分钟+ 英文视频离线出精准词级字幕并跑通 `subtitle_split`；无 GPL 扫描 0 命中 |
| **Phase 3：Qwen3 流水线** | 按 PoC 定案接入 `Qwen3-ASR 1.7B/0.6B` + 隐式伴生 `ForcedAligner-0.6B`（≤4.5 分钟 VAD 切块拼接 + 未对齐词线性插值与 `qa_flags` + 独立热词注入 + 引用计数卸载） | 中文/粤语/中英混杂/带 BGM 端到端跑通；`qc()` 与前端 QA 面板真实标黄未对齐段；卸载其一不损坏另一变体 |
| **Phase 4：自动路由、UI 与终验** | ≥2 引擎按需轻量 ONNX LID（3 点抽样）+ 已下载池静默路由；首启中英分流 + 纯 CPU 慢速提示；设置页/弹窗动态能力控件 + 独立热词 UI + 全站中英 i18n；`THIRD_PARTY_NOTICES.md` 与 Sidecar/NSIS 打包终验 | 端到端业务闭环 + 全量后端/前端/打包验收门禁 + 纯净机实测全绿 |

---

## D7｜Phase 0 PoC 实测锁死结果（2026-12-16 终版回填）

> 隔离实测环境：`Temp/asr-poc/`（主仓已跟踪文件零改动），机器：RTX 4060 Laptop 8 GB / Driver 617.14 · Ryzen 7 8845H 8C16T · Windows x64。完整命令与日志索引见 `Temp/asr-poc/REPORT.md`、`Temp/asr-poc/logs/dl-qwen3-1.7b-mccma.json`、`Temp/asr-poc/logs/qwen3-1.7b-onnx-bench.json`、`Temp/asr-poc/logs/qwen3-1.7b-onnx-probe2.json`（均经 AGY 主控独立复核实测）。

### 7.1 Qwen3 + ForcedAligner 最终运行时选型（候选 A 全纯 ONNX 胜出，含 1.7B & 0.6B）

1. **推荐唯一路线（候选 A：全纯 ONNX 生态，零 PyTorch、零 GPL/AGPL、零外部进程/零 TCP 端口）**：
   - **推理绑定**：`sherpa-onnx==2.0.4`（PyPI 官方 `win_amd64` 覆盖 `cp37–cp315`，含现网 `cp314`；Apache-2.0；`cp314` wheel 2.92 MB、SHA256 `750c9eba...0983f5`，解压净增 **7.18 MB**，wheel 内 0 DLL，仅含 `_sherpa_onnx.cp314-win_amd64.pyd` 并动态链接 `onnxruntime.dll`）。
   - **Parakeet-TDT-0.6B-v3（INT8 CPU）**：`csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8`（CC-BY-4.0，`hf-mirror.com` 直连可达，640.6 MiB；`encoder.int8.onnx` SHA256 `269c3819b33395c9a85b68afa6378d76cb52ccb2f38cb9e657285c23e0a1ebe8`）。原生带 `durations` 词级时间戳，**纯英文/24 欧语（词表 CJK=0，绝不可由路由派发中文）**。
   - **轻量 ONNX LID**：`csukuangfj/sherpa-onnx-whisper-tiny` INT8（MIT，`hf-mirror.com` 直连可达，98.8 MiB；单次推理 0.12–0.29 s，**强制前置 Silero VAD 门控**——实测裸 LID 在纯 BGM 段会误判 `la`/`km`，门控后 8/8 有语音窗口 100% 命中）。
   - **Qwen3-ASR 1.7B（ONNX q8 MatMulNBits CPU，高精度档）**：
     - 实测跑通 **`mccma/sherpa-onnx-qwen3-asr-1.7B-q8-2026-12-10`**（Apache-2.0，Weight-only 8-bit `MatMulNBits` + 4-bit Gather，避免朴素 `int8_dynamic` 激活异常值导致的复读崩坏；`hf-mirror.com` 无代理直连实测 27 MB/s，1m43s 下完 7 文件合计 **2200.7 MiB / 2.15 GiB**，7 项 SHA256 全部与仓库 README 逐字节一致；核心大文件 `decoder.q8a4g4.onnx.data` 1,939,988,480 B SHA256 `67cc4a922100d65b77e87f0a41bf28b579cd2aa1a633625eeaa7b15c8c66ef6f`、`encoder.int8.onnx` 314,222,162 B SHA256 `436fbd910a0c8914851e5ac1354e807be9f283d08a5da728adaa609731c41469`）。
     - **实测精度与稳定性**：在 `zh_en_10m.wav`（前 180 s，47 VAD 段）关键中英术语 **6/6 全中**（`Industrialized`/`appropriates`/`去压榨自然`/`nature`/`Capitalist`/`external goods`），**0 空段、0 `<asr_text>` 泄漏、0 复读循环**，精度与 1.7B GGUF 持平、明显强于 0.6B ONNX；在 `zh_bgm.wav` 裸跑即命中 `众议院`/`选区地图`/`中期选举`/`疫情封锁`/`讲古话题`/`中国银行`/`二零二零年`。
     - **实测速度（纯 CPU，零 GPU）**：`zh_bgm.wav`（300 s）RTF **0.0952**（28.57 s，4 线程）；密集双语 `zh_en_10m` 前 180 s 4 线程 RTF **0.6228**（112.1 s）；前 60 s 线程缩放实测 4 线程 RTF **0.6048** → 8 线程 RTF **0.5210**（10 分钟密集双语纯 CPU 约 5.2 分钟，无独显笔记本亦快于实时）。
     - **热词因果实测**：`from_qwen3_asr(..., hotwords=...)` 原生有效（对抗控制实验成功将 `众议院`→`中医院`、`讲古话题`→`讲股话题`、`快看中国`→`跨海中国`）。
     - **上游风险提示**：`mccma` 为社区 HF 仓库（非 `csukuangfj` 官方仓），ModelScope 暂未检索到对应镜像；代码侧必须全 7 文件强制 SHA256 校验，并保留 `0.6B` 官方仓作稳定兜底（后续可自建 HF/ModelScope/Release 镜像）。
   - **Qwen3-ASR 0.6B（INT8 ONNX CPU，轻量快速档）**：`csukuangfj2/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25`（Apache-2.0，`hf-mirror.com` 直连可达，942.8 MiB；`decoder.int8.onnx` SHA256 `4f6885be5959ae26af3089d38ee7972c5fafbeeb1cf8d5e76eab6d8b61ca5771`）。实测 CPU RTF **0.038–0.418**（远低于 ≤ 0.8 门槛）。
   - **伴生 `Qwen3-ForcedAligner-0.6B`（纯 ONNX + `onnxruntime` CPU，零 PyTorch）**：
     - 实测跑通 **`valoomba/Qwen3-ForcedAligner-0.6B-ONNX`**（Apache-2.0，`hf-mirror.com` 直连 30.3 MB/s；单文件 `onnx/model_q4.onnx` 1,048,397,349 B / 999.8 MiB，SHA256 `59b528896d70b34e57838e160d16d5f7cfc02d86c7c6ad46cdc57c25c15497b7`），仅用 `numpy` + 现网 CPU `onnxruntime`（1.31.1）+ 现网已有 `tokenizers` 复现 128-bin Whisper log-mel 与非自回归 `<timestamp>` 解码；3 条中文夹具端到端纯 CPU 墙钟 RTF **0.025–0.384**，喂通 `subtitle_split.py` 与 `subtitles.py:qc()` 全 0 违规。
     - 备选三段式权重 `Younicorn/Qwen3-ForcedAligner-0.6B-ONNX`（Apache-2.0，`q8` 合计 920 MB）已核验 `hf-mirror` 可达与 IO 张量一致，暂以单文件 `valoomba` `model_q4.onnx` 为首选。
2. **淘汰候选 B（`llama.cpp` GGUF + `llama-server`）的原因**：
   - 虽然 `ggml-org/Qwen3-ASR-1.7B-GGUF`（`Q8_0` 2404.0 MiB）通过常驻 `llama-server` 在 RTX 4060 上可达 CUDA RTF **0.024–0.174**（纯 CPU **0.345**），与现网 `models_root/cuda/` 无 DLL 冲突，但引入四项硬代价：① `llama-server` 监听 localhost HTTP **触碰仓库零 TCP 端口红线**（`llama-mtmd-cli` 逐段起进程 RTF 1.37–2.22 不可用）；② CUDA 运行时 + cudart 解压达 **1372.3 MB**；③ `system` prompt 热词实测完全无效；④ 1.7B 现已实测跑通纯 ONNX 路线，同用 `sherpa-onnx` 零新增运行时、零端口且支持中文热词，无需引入 `llama.cpp`。
   - **注**：1.7B 真实精度明确强于 0.6B（DSH 早期报告 §8.2b 称“1.7B 丢 3 窗英文”系 `scripts/zh_en_compare.py` 窗口切片逻辑 Bug，已独立核验修正）。

### 7.2 三引擎热词支持能力矩阵与截断上限

| 引擎 / 运行时 | 消费机制 | 英文 | 中文 | Phase 0 实测效果 | 硬上限与注意事项 |
| :--- | :--- | :---: | :---: | :--- | :--- |
| **Parakeet-TDT-v3 INT8**（`sherpa-onnx`） | `modified_beam_search` + `hotwords_file` + `modeling_unit='bpe'` + `bpe_vocab` | ✅ | ❌（词表 CJK=0） | `LibriVox` 0→2、错拼 `Libravox` 1→0，RTF 0.0567→0.0553（零代价） | **`bpe_vocab` 必须为纯 ASCII 路径**（中文路径 C++ 报 `Open vocab file failed`）；未填热词时默认走 `greedy_search`（更快且 WER 更优） |
| **Qwen3-ASR 1.7B / 0.6B ONNX**（`sherpa-onnx`） | **`OfflineRecognizer.from_qwen3_asr(..., hotwords=...)`**（不可调 `create_stream(hotwords=)`） | ✅ | ✅ | 0.6B 纠回 `众议院` 0→1、`中医院` 1→0（3–8 词 RTF 0.0365–0.0445）；1.7B 对抗因果实验 3 组定向纠偏全部生效（`众议院`→`中医院`、`讲古话题`→`讲股话题`、`快看中国`→`跨海中国`） | **建议安全上限 ≤ 20 词 / ≤ 100 字**；119 词（1557 字）会挤占 `max_total_len` 导致音频截断、RTF 飙至 0.372；且 ≥ 12 词时需关注轻度字数膨胀 |
| **Whisper**（`faster-whisper`） | `initial_prompt` | 弱 | 弱 | 中文纠回 `选区地图` 0→1（错拼 `选去` 1→0），零额外耗时 | 建议上限 ≤ 200 字符，防止诱发重复幻觉 |
| **Qwen3-ASR GGUF**（`llama-server`） | `system` message | ❌ | ❌ | 7 词 A/B 零改善且将「讲古话题」带偏为「讲股话题」 | 若启用 GGUF 变体，UI 应标注不支持热词 |

### 7.3 Sidecar 与按需资产体积净增实测

| 类别 | 资产 | 体积 | 分发方式 | 许可证 |
| :--- | :--- | ---: | :--- | :--- |
| **主包净增** | `sherpa-onnx` 2.0.4 (`cp314` win_amd64) | **+7.18 MB** | 打进 Sidecar | Apache-2.0 |
| 主包复用 | `onnxruntime` 1.31.1 / `tokenizers` | **+0 MB**（现网 venv 已有） | 复用现网 | MIT / Apache-2.0 |
| 按需模型 | `parakeet-tdt-0.6b-v3-int8` | 640.6 MiB | 按需下载 | CC-BY-4.0 |
| 按需模型 | `sherpa-onnx-whisper-tiny`（LID） | 98.8 MiB | 按需下载 | MIT |
| 按需模型 | `silero_vad.onnx` | 1.7 MiB | 按需下载 / 内置 | MIT |
| 按需模型 | `qwen3-asr-1.7b-q8`（ONNX，高精度档） | 2200.7 MiB | 按需下载（7 文件，含外部权重 `decoder.q8a4g4.onnx.data`） | Apache-2.0 |
| 按需模型 | `qwen3-asr-0.6b-int8`（ONNX，轻量档） | 942.8 MiB | 按需下载 | Apache-2.0 |
| 按需伴生 | `Qwen3-ForcedAligner-0.6B-ONNX`（`model_q4.onnx`） | 999.8 MiB | 随 Qwen3 1.7B/0.6B 隐式伴生（引用计数共享） | Apache-2.0 |
| 已淘汰参照 | `llama.cpp b13335` CPU 最小集 / CUDA+cudart 全套 | 31.7 MB / 1372.3 MB | 不采用（GGUF `llama-server` 触碰零端口红线） | MIT + NVIDIA EULA + LLVM-OpenMP |

> **注**：安装包实际 PyInstaller one-folder + NSIS 压缩后净增将在 Phase 2/4 打包实测补录。

### 7.4 `Qwen3-ASR 1.7B` 纯 CPU 实测 RTF 与 Phase 1–3 必须遵守的 4 条工程硬坑

1. **`Qwen3-ASR 1.7B` 纯 CPU 实测 RTF**：
   - **ONNX 路线（推荐，零 GPU / 零端口）**：`zh_bgm.wav`（300 s）RTF **0.0952**（4 线程）；密集双语 `zh_en_10m` 前 180 s 4 线程 RTF **0.6228**，前 60 s 线程缩放 4 线程 **0.6048** → 8 线程 **0.5210**（10 分钟密集双语纯 CPU 约 5.2 分钟；模型首次加载 ~10.2 s）。注：`decoder.int8.onnx` 引用同目录外部数据文件 `decoder.q8a4g4.onnx.data`（1.94 GB），下载与校验不可改名。
   - **对比基线**：`Qwen3-ASR 0.6B` ONNX 纯 CPU RTF **0.038–0.418**；淘汰的 GGUF `llama-server` 1.7B 纯 CPU RTF **0.3450** / RTX 4060 CUDA **0.024–0.174**。
2. **硬坑 ①（P0 打包阻断级）：Windows ML `system32\onnxruntime.dll`（1.17.1）抢注崩溃**：
   - `_sherpa_onnx.pyd` 动态链接 `onnxruntime.dll`；若未先加载现网 `onnxruntime`（1.31.1）或未把 `onnxruntime.dll` 放到 `_sherpa_onnx.pyd` 同目录，Windows 会优先加载 `C:\Windows\System32\onnxruntime.dll`（1.17.1），导致启动即触发 `0xC0000005`（`API version [28] is not available, only [1, 17]`）。
   - **解法**：Phase 2 打包与 `asr_worker` 初始化必须保证 `onnxruntime.dll`（1.31.1）与 `_sherpa_onnx.pyd` 同目录或前置 `os.add_dll_directory` + 先 `import onnxruntime`。
3. **硬坑 ②：Qwen3 ONNX 与 ForcedAligner 必须按 VAD 静音段切片喂入**：
   - Qwen3 ONNX `max_total_len` 必须 **≥ 2048** 且单次喂入音频 **≤ 20 s VAD 切片**（实测 270 s 整段喂入即使 `max_total_len=4096` 仍丢 633 字、RTF 飙至 1.10）。
   - ONNX ForcedAligner 必须仅喂入对应的 **VAD 语音段切片**（切勿传入至文件末尾的冗余窗口，否则 RTF 飙升 9.5 倍至 3.66）。
4. **硬坑 ③：Parakeet VAD 与 ASCII 路径约束**：
   - Parakeet 在英文上将 `min_silence_duration` 从 0.3 s 调至 **0.6 s** 可把正文 WER 从 5.15% 降至 **2.49%**、RTF 降至 **0.0425**；但 `max_speech_duration` **必须守在 ≤ 20 s**（120 s 长段会触发 transducer 提前截断）。
   - `bpe_vocab` 路径若含中文会报 `Open vocab file failed`；用户自定义中文 `models_root` 时需复制到临时 ASCII 路径或以短路径（`GetShortPathNameW`）传入。
   - **中文账户名 + 整卷关掉 8.3 短名（`fsutil 8dot3name set 1`）时前两步全空、第三步的 `%TEMP%` 也带中文** —— 退让链必须有第四站 `%PUBLIC%\\wb-asr-ascii-tmp`（路径不含用户名，恒 ASCII）。不补这一站，那台机器上热词腿必然失败，而现场报的是 `Open vocab file failed`，看起来像模型文件坏了。
5. **精度实测校准（供用户决定 D1 引擎定位与首启默认值）**：
   - **英文**：剥离 LibriVox 章节播报后的正文 WER —— 古籍（《傲慢与偏见》Ch1–2，1649 词）：Whisper `large-v3-turbo` **1.70%**、Parakeet-v3 INT8（`minsil=0.6`）**2.49%**、Qwen3-0.6B ONNX **3.46%**；现代英文（DTS 1961，1509 词）：Whisper **4.04%**、Parakeet-v3 **5.90%**、Qwen3-0.6B **7.62%**。但 **Whisper 丢弃了全部 3 段真实朗读的 LibriVox 章节播报（~90 词）**，Parakeet 与 Qwen3 均忠实转录。Parakeet 核心优势是 **纯 CPU 超高速（RTF 0.042–0.072，无 GPU 也能 10 分钟 28–42 秒跑完）+ 零显存 + 不漏转播报 + 原生英文热词有效**，但纯正文 WER 略高于 Whisper GPU。
   - **中英混杂**：在 `zh_en_10m.wav` 上 **Whisper 出现严重崩坏（7 段乱序 + 39 条 overlap error + 68 个 word 负时长，且有整段中文被当英文硬转）**；**Qwen3-1.7B（ONNX q8 与 GGUF 精度持平，关键术语 6/6 全中）与 Qwen3-0.6B ONNX（257 英文词，0 契约违规）均显著稳于 Whisper，且 1.7B 真实精度明显高于 0.6B**。
   - **纯中文/BGM**：缺少 ≥ 10 分钟人工逐字真值；在现有 300 s 带 BGM 样本（39 s 有效人声）上 1.7B ONNX 裸跑命中 7/8 实体（高于 Whisper 5/8 与 0.6B 4–5/8），需注意该样本量较小。

### 7.5 Phase 0 拍板定案（2026-12-16 用户确认，进入 Phase 1）

1. **架构路线锁定**：全纯 ONNX 生态 —— `Parakeet-TDT-0.6B-v3` + `Whisper-tiny LID`（Silero VAD 门控）+ **`Qwen3-ASR 1.7B (q8)` & `0.6B (int8)` 双档位** + 隐式伴生 `ONNX ForcedAligner 0.6B`（`valoomba` q4），彻底淘汰 `llama.cpp`（零 TCP 端口、零 PyTorch、主包仅增 `sherpa-onnx` +7.18 MB）。
2. **首启默认策略（选项 2）**：中文界面首启默认预选 **`Qwen3-ASR 1.7B` + 伴生 `ForcedAligner`**（合计 3.15 GB，一步到位高精度；向导标明纯 CPU 实测 RTF `0.52–0.62` 并提供同屏一键切 `Qwen3-ASR 0.6B` / `Whisper`）；英文界面首启默认预选 **`Parakeet-TDT-0.6B-v3`**（641 MB，纯 CPU 极速）。
3. **硬坑 ④（内存峰值编排硬规矩）**：Phase 3 的 Qwen3 流水线**严禁**同时常驻 `Qwen3-ASR-1.7B`（~2.2 GB）与 `ForcedAligner`（~1.0 GB）两个大 ONNX Session；必须采用**两段式内存编排**（先完成全部 VAD 切块 ASR 推理 → 显式释放 Recognizer + `gc.collect()` → 再加载 Aligner 对齐），避免 8 GB 内存机 OOM。
4. **镜像与完整性约束**：`mccma`（1.7B）与 `valoomba`（Aligner）为社区 HF 仓，模型规格必须预留多镜像回退位并强制逐文件 SHA256 校验；`decoder.q8a4g4.onnx.data` 严禁改名且须与 `decoder.int8.onnx` 同目录。

### 7.6 Phase 1 落地记录（2026-12-16，抽象层与地基已落盘）

> 本节是**现状登记**，不是新决策。上面的 D1–D7 仍是设计真源；这里只记「已经变成什么样」，免得下一轮拿旧口径当现状。**Phase 1 未安装任何新依赖**（`sherpa-onnx` 仍未进 `requirements-wb.txt`），也**没有实现 Parakeet / Qwen3 的推理**——那两个引擎目前只有模型登记项，调用 `get_engine()` 会抛 `WBError("UNSUPPORTED")`。

**1. `ASREngine` 抽象层（`video_workbench/workers/asr_engines/`）**

| 文件 | 现状 |
| :--- | :--- |
| `asr_engines/base.py` | `ASREngine` Protocol（`name` + `transcribe(spec, runtime)`）、`EngineRuntime` 数据类（`emit / load_audio / cpu_limit / register_cuda_dirs / pick_device / apply_native_thread_env` 六个注入点 + `log()/progress()/decode_audio()`）、注册表 `register_engine / list_engines / get_engine`、`hotword_prompt()` |
| `asr_engines/whisper.py` | `FasterWhisperEngine`：从 `asr_worker` **整体搬来**的 Whisper 实现，av 桩、探测缓存、`_thread_limit`、CUDA 目录注册逐条保留；模块末尾 `register_engine("faster-whisper", …)` |
| `asr_worker.py` | 594 → 312 行。**只留编排**：`main()` 子进程入口、`load_audio`、`format_srt`、`_runtime()`、`transcribe(spec)`（`get_engine(name).transcribe(...)`）。`_cpu_limit` / `_apply_native_thread_env` / `ensure_av_stub` / `_new_model` 等仍以 `X as X` 显式再导出，因为既有测试按模块属性打桩 |

- 未知引擎**不静默回落 Whisper**：`get_engine()` 抛 `WBError("UNSUPPORTED", "不支持的语音引擎：…")` 并在 detail 里列出可用引擎。
- `EngineRuntime` 的 `decode_audio(path)` 在 `ffmpeg_dir` 为空时**不传该关键字**，兼容既有单参 lambda 护栏。

**2. `infra/models.py`：9 个可选模型 + 3 个隐藏伴生组件**

- `SPECS` 由 6 条扩到 **9** 条：原 6 个 Whisper + `parakeet-tdt-0.6b-v3` + `qwen3-asr-1.7b` + `qwen3-asr-0.6b`。`DEFAULT_MODEL` 仍是 `large-v3-turbo`。
- `COMPONENT_SPECS` 新增 **3** 条隐藏组件（不进 `list_status()` 的主列表）：`qwen3-forced-aligner-0.6b`、`lid-whisper-tiny`（`subdir="lid"`）、`silero-vad`（`subdir="vad"`）。
- `ModelSpec` 新增 `engine / subdir / required_files / required_any / allow_patterns / companions / capabilities / license / mirrors`，每个模型带 `approx_label` 与 `folder`。
- **`capabilities` 的口径以 D7.2 的矩阵为准**：`qwen3` 记 `hotwords_max_items=20` / `hotwords_max_chars=100`（D7.2 的**建议安全上限**；实测 119 词 / 1557 字会挤占 `max_total_len` 导致音频截断、RTF 0.04→0.372）、`parakeet` 记 `hotwords_max_items=24` 并注明 `modified_beam_search` 的代价（`parakeet-hotwords-ab.json`：`LibriVox` 命中 0→2、误拼 1→0）、`faster-whisper` 记 `hotwords_best_effort=True`（`fw-hotwords-ab.json`：命中全 0，热词几乎无效）。**三个引擎里只有 Whisper 的 `supports_gpu` 是 True** —— Parakeet / Qwen3 走现网 CPU `onnxruntime`（D2.1 / D7.1 / D7.5），写 True 会让 Phase 4 露出一个点了没用的 GPU 开关。
- **Whisper 的文件判定逐字复刻旧行为**：`config.json` `min_bytes=0`（旧实现只判存在，不是 ≥2 字节）、`model.bin` ≥20 MB、`tokenizer.json` 与 `vocabulary.json` 至少一个。`test_models.py` / `test_onboard.py` / `test_route_progress_and_onboard_ui.py` 三处钉着它。
- `is_downloaded()` = 主模型 + **全部伴生**都齐；`resolve_for_use()` 缺任一伴生抛 `DEPENDENCY_MISSING` 并在 detail 点名缺哪个。
- `remove()` 有**共享伴生引用计数**：卸载 1.7B 时若 0.6B 还在用同一个 Aligner，伴生留着；判据是「该组件 id 出现在别的 spec 的 `companions` 里，**且那个模型用 `_files_ok` 判得过**」——不是目录存在。取消过一次 0.6B 下载会留下空壳目录，拿 `exists()` 当「还在用」会让 1 GB 的 Aligner 永久残留。
- `download()` 串联主模型 + 缺失伴生，进度按**聚合体积**报 0→1，不是每个组件各报一遍。
- 新增 `verify_checksums()`（只读）与 `_verify_and_scrub()`（删坏文件 + 抛 `NETWORK`）；SHA256 逐文件登记，`decoder.q8a4g4.onnx.data` 的 1.94 GB 外部数据文件与 `decoder.int8.onnx` 同目录的约束写进了代码注释。
- **静态目录已拆到 `infra/model_catalog.py`**（`SPECS` / `COMPONENT_SPECS` / `ModelSpec` / `ModelFile` / `DEFAULT_MODEL` / `ENGINE_*` / `_BY_NAME` 等）：那边只有数据，`models.py` 只留会失败的动作（`spec()` / `_files_ok()` / 下载 / 校验 / 卸载）并把名字原样再导出，既有调用点一个都不用改。

**3. `cache_key()` 扩容与引擎解析**

- `cache_key()` 增 `engine`、`hotwords`、`aligner_version` 三个入参；**空值不进键**（直接调 `cache_key()` 的旧调用点拿到的键与扩容前逐字节一致），非空 `engine` 确实会进键，所以 handler 总是传解析后的引擎名 ⇒ 扩容后第一次跑老项目会平稳缓存未命中并重算一遍（符合 D5.2 约定）。热词用 `",".join` 序列化，list/tuple 同键。
- 引擎解析优先级 **payload > `cfg.transcribe.engine` > `spec.engine`**（`_resolve_engine()`），不匹配抛 `VALIDATION` 并点名两侧；**不改写 `cfg`**（弹窗覆盖不许污染全局设置）。
- `_hotwords_for()` 按引擎 `capabilities` 截条数与字符数，不是一刀切。
- `_aligner_version()` 用伴生文件「文件名 + 字节数」做指纹，进缓存键 ⇒ 换 Aligner 权重会让旧缓存失效。

**4. 配置面（`config.py` / `app/service.py`）**

- `TranscribeConfig.hotwords: list[str]`；模块级 `ASR_ENGINES = ("auto", "faster-whisper", "parakeet", "qwen3-asr")`、`HOTWORDS_MAX_ITEMS=50`、`HOTWORDS_MAX_CHARS=500`。
- `split_hotwords()`（不截断，给校验数真实条数）与 `normalize_hotwords()`（截到上限，不抛）分开；**热词清洗必须在 `_fill()` 之前**，因为 `_fill` 的 `list[...]` 分支遇到字符串会抛。
- **`load()` 与 `apply()` 走两条腿**（`_with_clean_hotwords(..., truncate=)`）：`load()` 静默截断（旧配置不该因为热词多几条起不来），`apply()` **不截断**——apply 先洗再 `validate()`，洗的时候就砍到 50 条会让 `_check_hotwords` 永远看不到第 51 条，用户新加的词被无声吞掉、界面却还显示着它。
- 新增公开入口 `check_hotwords(value)`（洗 + 校验，返回列表）：上限判据只有一份，RPC 侧不再自己写一遍「最多 50 条」。
- **`transcribe.start` 在入队之前就挡**：非法 `engine`（不在 `ASR_ENGINES` 内）与超限 `hotwords` 直接 `VALIDATION`，**0 条 job 提交**。放进 payload 让 handler 报错的代价是用户拿到一条 `PROCESS_FAILED` 的假失败，批量选十个项目就是十条。
- `_check_engine_model()` 做「引擎 ↔ 模型」配对校验（`auto` / 空跳过），延迟 import `models` 以避开 `config` ↔ `models` 循环。
- `transcribe_start(engine=..., hotwords=...)` 只写进 `payload_base`，**绝不写 `self.cfg.transcribe`**；`transcribe_models(engine="")` additive 增 `engine_filter / engines / downloaded_engines / hotwords`，`current` 不在筛选结果时归 `""`。

**5. 测试与验收读数**

- 新增 `tests/wb/test_asr_phase1_foundation.py`（**58 条，11 组**）：热词归一 / 注册表与未实现引擎报错 / 模型目录与伴生引用计数 / 配置枚举与配对校验 / `cache_key` 变化与冲突 / service additive 与过滤 / **`normalize_word_text` 与 `normalize_segments` 的 7 条**（`▁` 剥离、段文本 strip、拉丁词保留前导无尾随、CJK 无边界空格、时间戳钳制、跨段连续 `seq`、`qa_flags` 空值不写键、空词丢弃）/ **`asr_worker.transcribe` 端到端真的走过归一化** / **Whisper 消费热词 3 条**（`initial_prompt` 非空传入、空热词不传、按词边界退让）/ **热词变更触发缓存未命中（handler 端到端）** / **`apply()` 对 >50 条与 >500 字符真报 `VALIDATION`**（+ load 仍静默截断）/ **`transcribe.start` 入队前挡非法引擎与超限热词（0 job 提交）**。
- `test_service_transcribe.py` 的 6 模型断言改成 9 模型 + `engines` + 伴生不混入，另加过滤与 `downloaded_engines` 两条。
- AGY 宿主机独立验收实测：
  - Phase 1 变更 11 个 Python 文件：`ruff check` 与 `ruff format --check --diff` 全绿（0 告警 / 0 diff）；不可变锁定资产 `git diff` 零变动；
  - Phase 0 六套实下权重目录真盘校验（`parakeet-tdt-0.6b-v3`、`qwen3-asr-1.7b`、`qwen3-asr-0.6b`、`qwen3-forced-aligner-0.6b`、`lid-whisper-tiny`、`silero-vad`）：6/6 `_files_ok=True`、26/26 登记 SHA256 全匹配；
  - 真实 Whisper `large-v3-turbo` 子进程端到端闭环（`transcriber.make_transcribe_handler` → `asr_worker.py` → `normalize_segments` → `transcript.json/srt` + SQLite 落库 → 二次缓存命中 `cached=True` → 加热词缓存失效重跑 `cached=False`）全通过；
  - 宿主机单进程全量 `pytest tests/wb -q`：**3240 passed**（修复本档两处绝对路径隐私扫描后 `test_privacy_scanner.py` 0 违规通过；另 4 条 `test_summary_error_display.py` 变异测试因当前环境跳过 13 条 Playwright 浏览器用例而报缺失，与 Phase 1 改动无关）。

**6. Phase 1 明确没做的事**

- 没有 `sherpa-onnx` 依赖、没有 Parakeet / Qwen3 / Aligner / LID / VAD 的推理实现（目前只有模型登记，未注册引擎按 `WBError("UNSUPPORTED")` 拦阻）。
- 没有 Auto 路由（`ENGINE_AUTO` 目前等价于「按 `spec.engine` 解析」，真正的 3 点 LID 抽样在 Phase 4）。
- 没有 `qa_flags` / 未对齐词线性插值（D5 第 3 条），那是 Phase 3。
- 没有前端能力控件与热词 UI（D5 第 4 条），那是 Phase 4。

### 7.7 Phase 2 落地记录（2026-12-16，Parakeet 真接入 + 打包链 + 双语演示素材）

> 同样是**现状登记**。D1–D7 仍是设计真源；这里只记 Phase 2 把哪几件事从「登记项」变成了「能跑的东西」，以及**仍然没做**的边界。

**1. 新增两个模块（`video_workbench/workers/asr_engines/`）**

| 文件 | 职责 |
| :--- | :--- |
| `onnx_utils.py` | sherpa/ORT 的**加载顺序**与三条共用地基：`ensure_sherpa_onnx()`（先 `import onnxruntime`，再把 `onnxruntime/capi` 挂进 DLL 搜索链，最后 import sherpa；句柄留在模块级 list 防 GC）、`ascii_safe_path()`（纯 ASCII 直返 → 8.3 短路径 → 复制到 ASCII 临时目录 → 复制到 `%PUBLIC%` 下的恒 ASCII 目录，四步退让；落在 `tmp_dir` 之外的副本登记进 `created`，由 `transcribe` 的 `finally` 单独删）、`chunk_audio()` / `segment_speech_vad()`（VAD 按静音切大段，再对每段做**二次定长切分**） |
| `parakeet.py` | `ParakeetEngine`（注册名 `parakeet`）：`words_from_subword_tokens()` 子词合词 + 毫秒偏移 + 单调无重叠钳制、`segments_from_words()`（12 s / 80 字符双上限）、`write_hotwords_file()`（一行一词、**强制裸 LF**）、`_build_recognizer()` 决定热词腿是否开启 |

- **加载顺序是结论不是风格**：`_sherpa_onnx.pyd` 按名字找 `onnxruntime.dll`，先加载的那份赢。System32 里是 1.17.1，抢到就 `0xC0000005` / `API version [28] is not available, only [1, 17]`（D7.4 硬坑 ①）。**「DLL 在不在」不能当判据**——删掉 DLL 后进程仍 `rc=0`，只有 `import` 顺序和实际注册调用能判。
- **二次定长切分是硬保证**：VAD 的 `max_speech_duration` 分支只在「最后一段静音」处切，连续说话超 20 s 时仍会吐超长段，而超长段正是 transducer 提前截断（尾部整段丢失）的触发条件。
- **热词两条路径都必须纯 ASCII**：带中文时 sherpa 报 `Open vocab file failed`，而用户的 `models_root` 常带中文（D7.4 硬坑 ③）。缺 `bpe.vocab` 时退回 `greedy_search` 并记 `hotwords_unavailable`——开 beam search 只会更慢、命中一点不变。
- **`write_text` 必须显式 `newline="\n"`**：Windows 默认把 `\n` 翻成 `\r\n`，而 sherpa 是 C++ 读文件按 `\n` 切行，粘在词尾的 `\r` 让热词一条也命中不了，日志里什么都不报。这条是 Phase 2 施工时被字节断言抓出来的。
- **VAD 是优化不是前提**：`faster_whisper` 自带的 `silero_vad_v6.onnx` 起不来时退回定长切块并记 `vad_unavailable`；VAD 判整段没语音（唱歌/说唱/强 BGM）时关 VAD 重跑一次并记 `vad_fallback`。
- **不私自切 Whisper**：语种不在支持列表时只 `log` 提示（D5.1）。静默换引擎会让用户以为 Parakeet 的中文能用，而实际跑出的是 Whisper 的字幕。`language_probability` 恒 `0.0`（不做 LID 就不编置信度），`device="cpu"` / `compute_type="int8"`。

**2. `hotwords_limit_kind`：把「超限会怎样」写进能力矩阵**

`infra/model_catalog.py` 的三个 `_*_CAPS` 各加 `hotwords_limit_kind`，因为「超过上限」在三个引擎上是三件不同的事，只记一个条数会让 Phase 4 的 UI 说不出真话：

| 引擎 | 取值 | 超限的实际后果 |
| :--- | :--- | :--- |
| `faster-whisper` | `best_effort` | 拼进 `initial_prompt`，多了就挤掉正文，命中率本来就接近 0 |
| `parakeet` | `slow_down` | `modified_beam_search` 的候选池被撑大，只变慢，不会丢音频 |
| `qwen3-asr` | `hard_cut` | 挤占 `max_total_len` ⇒ **音频被截断**（实测 119 词/1557 字时 RTF 0.04→0.372） |

**3. 打包链四处（缺任一处，源码态全绿、冻结态崩）**

| 位置 | 内容 |
| :--- | :--- |
| `video_workbench_sidecar.spec` | `_WANT` 增 `sherpa_onnx`（`collect_all` 会把 `lib/_sherpa_onnx*.pyd` 一起收）；`hiddenimports` 增 `video_workbench.workers.asr_engines` 与 `.base` / `.onnx_utils` / `.whisper` / `.parakeet` 五条 |
| `scripts/accept_desktop_package.py` | 新 `check_sidecar_sherpa()`：`_internal/sherpa_onnx/lib/_sherpa_onnx*.pyd` 与 `_internal/onnxruntime/capi/onnxruntime*.dll` 缺一即红，并点名缺的是哪条 |
| `scripts/build_desktop_release.py` | `preflight` 判英文素材在位；`verify_sidecar` 的 (b2) 段逐字节比包内 `demo_intro_en.mp4` 与真源，(b3) 段复用 `accept_desktop_package.check_sidecar_sherpa()`（单一真源） |
| `.github/workflows/build-windows.yml` | import 校验显式先 `import onnxruntime` 再 `import sherpa_onnx` 并打印双版本；15b 门禁加 `_sherpa_onnx*.pyd` ≥1 + `onnxruntime*.dll` ≥1 + `demo_intro_en.mp4` ≥1 |

**为什么 `hiddenimports` 少一条就是 `UNSUPPORTED`**：引擎是在 `asr_engines/__init__.py` 里 `register_engine` 的，PyInstaller 只静态追不到这层隐式引用；冻结态漏了 `.parakeet` 时注册表里就没有这个名字，选它直接报不支持，而源码态一切正常。

**4. 双语演示素材（D3 Q9 = 2A 的落地）**

- `video_workbench/resources/demo/` 现有两对：`demo_intro.mp4` 288,752 B + `demo_intro.txt` 1,054 B（zh-CN）、`demo_intro_en.mp4` 239,343 B + `demo_intro_en.txt` 828 B（en-US）。英文版 **< 1.5 MB** 的约束在 `tests/wb/test_asr_phase2_parakeet.py` 里钉着。
- `core/onboard.py`：`wants_english()` 只认 `en` 前缀、`demo_names()` / `demo_path()` 按语言分流、`demo_state()` 返回 `{"available","path","language"}`。**英文版缺失时平滑回退到原版**并把 `language` 报成 `"zh"`——回退必须可观测，否则界面说不清用的是哪份；打包漏一个 mp4 不该让英文界面的演示整块消失。
- `app/service.py` 的 `app_demo_import(language="")` 按界面语言或显式参数选配，payload 增 `language` 键；零参调用在中文界面下行为逐字不变（既有 `test_demo_import.py` 的零参断言仍绿）。
- **为什么要第二份而不是给第一份配字幕**：英文界面的默认引擎是 Parakeet（只支持英文与欧洲语言），拿中文语音喂它会转出乱码，用户第一次见这个产品就学到「它不准」。
- 素材自生成说明（Pillow 画面 + 系统 SAPI5 语音 + FFmpeg 编码、无第三方素材）登记在 `THIRD_PARTY_NOTICES.md` 的「Built-in demo media」一节。

**5. 测试与实测读数**

- 新增 `tests/wb/test_asr_phase2_parakeet.py`（**45 条，8 组**）：sherpa 加载顺序与 DLL 注册 / ASCII 路径四步退让 / 切块 20 s 硬上限与 VAD 参数透传 / 子词合词与毫秒偏移与单调无重叠 / **跨切片时间戳全局不重叠（词与段两处，含 `qc()` 零 overlap 断言）** / 热词腿 greedy↔beam 选择与缺 `bpe.vocab` 回退 / `vad_fallback` 与 `vad_unavailable` / 语种不符只记日志 / 返回契约形状 / 英文素材在位与分流与回退 / `app.demo.import` 中英分流 / spec 与 requirements 接线 / 三引擎 `hotwords_limit_kind` 全覆盖 / `check_sidecar_sherpa` 四条（绿 + 三种缺件）/ **CI import 顺序（`onnxruntime` 必须排在 `sherpa_onnx` 之前）** / **本地构建阶段 3 的 sherpa 门禁（含「不许再写一份 pyd glob」的单一真源锁）** / **`%PUBLIC%` 退让与溢出副本清理**。
- 八条**牙齿**住在 `scripts/asr_phase2_teeth.py`（一个 pytest 插件 + 自跑驱动，八条牙齿都在 `pytest_configure` 里打补丁，因为测试模块 `from … import` 的别名在 import 期就绑死了）：反序 import、去掉二次切分、热词文件用 CRLF、`ascii_safe_path` 原样返回、英文素材不回退、**跨片拼接丢掉 `end_ms` 地板**、**段钳制只判 `last_start`**、**摘掉 `%PUBLIC%` 那一步退让**。现读读数：`[1]..[8] RED ok` / **`合计 8 条牙齿，8 咬中，0 条没牙`** / `EXIT=0`。跑法（在仓库根）：`& .venv/Scripts/python.exe -u scripts/asr_phase2_teeth.py`；环境里另有本机专用 pytest 补丁时用 `WB_PYTEST_EXTRA_PLUGINS=<插件名>` 追加，**脚本本身不点名任何本机 hack**（那属于机器环境，不是这个仓库的判据）。**它住进仓库而不是 `%TEMP%`**：只活在临时目录里的验证脚本等于不存在（同 `scripts/sync_mirror_sentinel.py` 的教训）；驱动里也顺手记了「rc ∉ (0,1) 或出现 ERROR 一律按 BROKEN 报，不许读成没牙」这条口径。
- 本机定向回归（22 个测试文件）：**401 passed, 1 skipped**（skip 是 `test_summary_prompt_source.py` 的「源侧提示词目录不在这台机器上」，不是通过）。
- `ruff check` 与 `ruff format --check`（11 个变更/新增 py 文件，含 `scripts/asr_phase2_teeth.py`）：`All checks passed!` / `11 files already formatted`。`scripts/` 整目录复跑时另有 `link_bili_scribe.py` 与 `probe_frozen_mcp.py` 两条未格式化，**这两个文件本轮没碰过**（`git status --porcelain -- scripts/` 只列出 `accept_desktop_package.py`、`build_desktop_release.py` 与新增的 `asr_phase2_teeth.py`）。

- AGY 宿主机独立实测验收（真实 671 MB Parakeet 权重 + 真实子进程闭环）：
  - **11 分钟长音频（`en_10m.wav`，660.0 s）纯 CPU**：4 线程墙钟 **40.45 s**（**RTF = 0.0613**，远低于 ≤ 0.15 门槛）；产出 123 段 / 1,814 词，词级 `seq` 连续、0 词重叠、0 段重叠、0 负时长、`subtitles.qc()` 0 error / 0 overlap；`vad=False` 固定 20 s 切块复测同样 0 词重叠 / 0 段重叠 / 0 `qc()` error；
  - **英文首启演示闭环（`demo_intro_en.mp4`，非 ASCII `models_root`）**：`make_transcribe_handler` → 真实 `asr_worker.py` 子进程 → `ParakeetEngine` → `normalize_segments` → `transcript.json/srt` + SQLite 落库（6.81 s）→ 二次缓存命中（0.002 s，`cached=True`）→ 加热词缓存失效走 `modified_beam_search`（7.90 s，`cached=False`）→ 喂入 `subtitle_split.split_subtitles` 断成 8 条字幕后 `subtitles.qc()` **0 error / 0 warn**；
  - **真实热词 A/B（`en_60s.wav`，非 ASCII `models_root`）**：`greedy_search` 命中 `LibriVox` 2 次并错拼 `librevox` 1 次；启用热词 `modified_beam_search` 后 3/3 全部精准命中 `LibriVox`，错拼归零；
  - **中文用户名 + 关 8.3 短名退让实测**：宿主机实测 `%PUBLIC%` 溢出目录可写、字节一致并在 `finally` 中清零；
  - **合规与上游可达**：`gpl_scan.scan_for_gpl` 扫描已装 `sherpa_onnx`（15 文件）**0 GPL 命中**；`hf-mirror.com` 实查全部 6 个新模型/组件仓库文件清单与 `model_catalog.allow_patterns` 匹配 **6/6 零缺失**；
  - **Phase 2 全量单进程回归**：宿主机单进程 `pytest tests/wb -q` **3,285 passed, 119 skipped**（相对 Phase 1 净增 +45 条全绿；`test_privacy_scanner.py` 0 违规；仅余 4 条既有 `test_summary_error_display.py` Playwright 缺失跳过导致的变异测试失败，与 Phase 2 无关）。

**6. Phase 2 明确没做的事**

- **没有 Qwen3-ASR / ForcedAligner / LID 的推理实现**（Phase 3）：`qwen3-asr` 仍是登记项，`get_engine()` 对它抛 `WBError("UNSUPPORTED")`。
- **没有 Auto 路由与 3 点抽样 LID**（Phase 4）：`ENGINE_AUTO` 仍等价于「按 `spec.engine` 解析」；英文界面首启默认引擎/模型切到 `parakeet-tdt-0.6b-v3` 亦归 Phase 4 首启向导分流落地。
- **没有 `qa_flags` / 未对齐词线性插值**（Phase 3，D5 第 3 条）。
- **没有前端能力控件与热词 UI**（Phase 4，D5 第 4 条）；`hotwords_limit_kind` 是给那一轮准备的输入，当前无消费者。

### 7.8 Phase 3 落地记录（2026-12-16，Qwen3-ASR 1.7B/0.6B + 伴生 ForcedAligner + 词级对齐与降级闭环）

> 同样是**现状登记**。D1–D7 仍是设计真源；这里记 Phase 3 已落盘的模块、契约边界与宿主机真闭环读数。本阶段未改动 `parakeet.py`（Phase 2 八条牙齿零触碰），亦未提前抽离 Phase 4 的 Whisper-tiny LID 与 Auto 3 点路由。

**1. 新增与改动模块**

| 文件 | 职责与落地细节 |
| :--- | :--- |
| `video_workbench/workers/asr_engines/qwen3_aligner.py` | 纯 `numpy` 128-bin Whisper `logmel`（防御空音频与 `<= 200` 采样极短音频，避免 `np.pad(..., mode="reflect")` 与空尾帧 `ValueError`）、`feat_out_len`、同构 `word_list_of`、防空输入 LIS `fix_timestamp`、`punctuated_tokens_of` / `map_aligned_words_to_text` 原标点回映（闭标点归前词、开括号/开引号归后词、拉丁保留前导空格、CJK 无边界空格）、按字数线性插值 `interpolate_words`、`validate_aligner_dir` 与 `Qwen3ForcedAligner`（含 `close()` 与上下文管理器）；**模块顶层零 `numpy`/`onnxruntime`/`tokenizers` import** |
| `video_workbench/workers/asr_engines/qwen3.py` | `Qwen3ASREngine`（注册名 `qwen3-asr`）：同时支持 `qwen3-asr-1.7b`（校验同目录外部权重 `decoder.q8a4g4.onnx.data`，上报 `compute_type="q8"`）与 `qwen3-asr-0.6b`（上报 `compute_type="int8"`）；纯 CPU ONNX，统一走 `onnx_utils.ensure_sherpa_onnx()` 与 `onnx_utils.segment_speech_vad(..., max_speech_duration_s=20.0, min_silence_duration_ms=300)`（不动 `onnx_utils` 默认 `600`）；`from_qwen3_asr` 显式传 `max_total_len=2048`、`max_new_tokens=256`、`provider="cpu"`、热词仅由此入口注入（`<= 20` 词 / `<= 100` 字，严禁传 `create_stream()`）；**两段式内存编排**（Stage 1 独立栈帧跑完全部切片 ASR → `finally` 释放 Recognizer + `gc.collect()` → Stage 2 加载 Aligner 仅对单 VAD 切片对齐 → `finally` `close()` + `gc.collect()`）；超 12 s / 80 字优先按标点断段且段文本与词拼接逐字一致 |
| `video_workbench/workers/asr_engines/__init__.py` | 导入并导出 `Qwen3ASREngine`；注册表名单锁更新为 `["faster-whisper", "parakeet", "qwen3-asr"]` |
| `video_workbench/core/subtitles.py` | `qc()` 识别段级或词级 `qa_flags` 含 `unaligned_words`，每段最多产出 1 条 `level="warn"`（黄标）质检项，兼容无 `qa_flags` 旧项目 |
| `video_workbench_sidecar.spec` | `hiddenimports` 增 `.qwen3` 与 `.qwen3_aligner`；`_WANT` 显式增 `"tokenizers"`，避免冻结态缺 Rust 分词器扩展 |

**2. 异常与降级口径（已由单测与真闭环钉死）**

- **伴生缺失前置阻断**：`word_timestamps=True` 且伴生目录缺失或缺少 `onnx/model_q4.onnx` / `tokenizer.json` 时，在加载 Qwen3-ASR 推理前即抛 `WBError("DEPENDENCY_MISSING")` 并点名 `qwen3-forced-aligner-0.6b`；`models.resolve_for_use()` 与 `transcriber.py` 已有 `companions` 传递与缺件拦阻。
- **会话初始化异常整批降级**：伴生文件齐全但 `Qwen3ForcedAligner` 初始化抛异常时，整批降级为按字数线性插值，写 `notes: ["aligner_fallback"]` 与 `qa_flags: ["unaligned_words"]`，零丢词。
- **单切片对齐失败/空结果局部降级**：仅对该切片线性插值并标 `qa_flags: ["unaligned_words"]`（记 `aligner_partial_fallback`），不拖垮整条任务，其余切片保持精确对齐。
- **显式 `word_timestamps=False`**：跳过加载 Aligner，直接按字数线性插值并标 `qa_flags: ["unaligned_words"]`（不记 `aligner_fallback`）。

**3. 离线契约测试与宿主机真实业务闭环读数**

- **测试套件**：`tests/wb/test_asr_phase1_foundation.py` 更新注册表锁为三引擎（未知引擎改测 `"nonexistent-engine"`）；新增 `tests/wb/test_asr_phase3_qwen3.py`（**23 条，9 组**，含模块顶层懒加载 AST 守卫、极短音频 `logmel`、标点回映与 `subtitle_split` 精确对齐、硬参数/热词/VAD=300ms/单片输入、生命周期日志 + `weakref` 两段式释放、缺失/初始化失败/单切片降级/`word_timestamps=False`、跨片防重叠、`qc()` 黄标、`transcriber` 伴生传递、spec 接线与 Aligner 张量契约）；顺手脱敏 `tests/wb/test_asr_phase2_parakeet.py` 一处历史注释中的内部目录名，使 `test_privacy_scanner.py` 活仓 0 违规通过（18/18）。
- **代码质量与全量回归**：
  - 变更/新增 7 个 Python 文件 `ruff check`（`All checks passed!`）与 `ruff format --check --diff`（`7 files already formatted`）全绿；
  - `scripts/asr_phase2_teeth.py` 复核：`8/8` 咬中、`0` 条没牙；不可变锁定资产与 `parakeet.py`、`rpc_baseline.txt` `git diff` 零变动；
  - 宿主机单进程全量 `pytest tests/wb -q`：**3,308 passed, 119 skipped**（相对 Phase 2 净增 +23 条全绿；`test_privacy_scanner.py` 0 违规；仅余 4 条既有 `test_summary_error_display.py` Playwright 缺失跳过导致的变异测试失败，0 新增失败）。
- **宿主机真实业务闭环**（纯中文 `models_root` 目录联接复用 Phase 0 真权重 + `make_transcribe_handler` → 真 `asr_worker.py` 子进程 → `transcript.json/srt` + SQLite → 缓存命中与热词缓存失效 → `subtitle_split` → `subtitles.qc()`）：
  - **纯中文模型目录实测**：`from_qwen3_asr`、`ort.InferenceSession`、`Tokenizer.from_file` 在纯中文目录路径下全部零报错跑通；`1.7B` 与 `0.6B` 共享同一份 `qwen3-forced-aligner-0.6b` 目录；
  - **`Qwen3-ASR 1.7B` + `ForcedAligner`（`zh_bgm.wav`，300 s）**：冷跑墙钟 **58.13 s**（RTF **0.1938**，峰值 RSS **3391.2 MB**，两段释放→加载严格有序），4 段 / 173 词，**4/4 段精确匹配词拼接**、自然标点完整保留、`raw_qc` 与 `split_qc`（断为 17 段）均 **0 error / 0 overlap**；二次同参命中缓存（**0.30 s**，`cached=True`）；加热词 `["众议院", "选区地图", "杠杆中国"]` 触发缓存失效重跑（**61.33 s**，RTF **0.2044**，峰值 RSS **3436.5 MB**），成功将 `客港中国` 纠偏为 `杠杆中国`；
  - **`Qwen3-ASR 1.7B` + `ForcedAligner`（`zh_en_10m.wav` 前 90 s 密集双语）**：墙钟 **87.95 s**（RTF **0.9772**，含 1.7B 加载 + ASR + 释放 + Aligner 加载 + 对齐，峰值 RSS **3271.6 MB**，两段严格有序），11 段 / 401 词，**11/11 段精确匹配词拼接**，断句后 40 段、`qc()` **0 error / 0 overlap**；
  - **`Qwen3-ASR 0.6B` + 共享 `ForcedAligner`（`zh_bgm.wav`，300 s）**：冷跑 **38.79 s**（RTF **0.1293**，峰值 RSS **2206.8 MB**，两段严格有序），5 段 / 175 词，**5/5 段精确匹配**、`qc()` **0 error / 0 overlap**；
  - **`Qwen3-ASR 0.6B` + `word_timestamps=False`（`zh_bgm.wav`，300 s）**：跳过 Aligner 耗时 **19.20 s**（RTF **0.0640**，峰值 RSS **2206.8 MB**，与开启 Aligner 峰值完全一致，印证两段式内存未叠加），5 段全部标记 `unaligned_words`，`subtitles.qc()` 准确产出 **5 条 `warn` / 0 error**。

**4. Phase 3 明确没做的事**

- **没有 Whisper-tiny LID 与 Auto 3 点抽样路由**（留给 Phase 4）。
- **没有前端能力控件、热词 UI、首启中英分流与全站 i18n**（留给 Phase 4）。
- **未修改 `parakeet.py`**（Phase 2 八条牙齿保持完好）。

### 7.9 Phase 4A 落地记录（后端：Whisper-tiny LID + Auto 引擎路由 + 打包门禁）

> 现状登记。D1–D7 仍是设计真源；这里只记 Phase 4A 已落盘的模块、契约边界与宿主机真读数。
> **本阶段只做后端**：`desktop/src/**` 一个字节没碰，前端能力控件 / 热词 UI / 首启中英分流界面留给 Phase 4B。
> `parakeet.py` 未改动（Phase 2 八条牙齿保持完好），`rpc_baseline.txt` 未动。

**1. 新增与改动模块**

| 文件 | 职责与落地细节 |
| :--- | :--- |
| `video_workbench/workers/asr_engines/lid.py`（新增） | 组件 `lid-whisper-tiny`（Whisper-tiny encoder+decoder int8，`required_files` 现推文件名，不抄第二份）；`probe_offsets` 取**区带中心**三点（不是从 0 起步），素材短于一个窗口整段用一次；**先 VAD 再 LID**；`aggregate` 中/粤任一票即 `zh`、全欧语取多数票具体码、非欧非中且票面一致取该码、其余空串；`detect_language` **永不抛**，恒定返回 `{language, votes, windows, skipped, reason, elapsed_s}`；**模块顶层零 `numpy`/`onnxruntime`/`sherpa_onnx`/`tokenizers`**，只从 `.onnx_utils` 取 `SAMPLE_RATE` 与 `ensure_sherpa_onnx` |
| `video_workbench/core/asr_router.py`（新增） | `engine_for_language` / `best_model` / `lid_ready` / `route` / `describe`；`route()` 恒定 12 键，`reason` 取值 `manual`/`language`/`single_engine`/`lid`/`lid_empty`/`lid_error`/`no_pool`；**只在 `downloaded_engines` 池内决策**、**只在换引擎时才换模型**、**绝不改 cfg**；欧语表与 LID 同读 `model_catalog._EUROPEAN` 的**模块属性**（不 import 别名） |
| `video_workbench/core/transcriber.py`（改动） | 路由块插在**音频抽取之后、`progress(0.05, stage="检查缓存")` 之前**；换掉 `(engine, model)` 后下游 `_hotwords_for` / `_aligner_version` / `cache_key` / `models.resolve_for_use` 全部吃新的这一对；热词原始值抽成 `_raw_hotwords(payload, cfg)` 供换引擎后重算 |
| `video_workbench/core/onboard.py`（改动，纯 additive） | 新增 `recommended_asr(cfg)`，`report()` 尾部追加 `"recommended_asr"` 键；**既有六步与既有键一个没动**；`cuda_state` 包 try/except 兜底 `False`（`FakeCfg` 无 `app` 段时不抛） |
| `video_workbench/app/service.py`（改动） | `transcribe.models` 载荷追加 `lid_downloaded`（内部 try/except 兜 `False`） |
| `video_workbench_sidecar.spec`（改动） | `hiddenimports` 增 `video_workbench.workers.asr_engines.lid`（该模块只在 `asr_router` 函数体内 import，静态分析收不到） |
| `scripts/accept_desktop_package.py`（改动） | 新增独立 `check_sidecar_tokenizers(sidecar_dir)`：查 `_internal/tokenizers/tokenizers*.pyd`，**空壳目录必须红**（import 会成功、只有推理才崩）；deep_gates 增 `(d2c)` 段与 `artifacts["sidecar_tokenizers"]`。`check_sidecar_sherpa` 签名与行为**一字未动** |
| `scripts/build_desktop_release.py`（改动） | import 改成 `check_sidecar_sherpa, check_sidecar_tokenizers`；`(b3)` 之后增 `(b4)` 段。**脚本里不出现第二份 `tokenizers*.pyd` glob 字面**（判据复用，不复制） |
| `THIRD_PARTY_NOTICES.md`（改动） | Whisper-tiny (LID) 行改标 `(hidden companion component, Phase 4A)`；Silero VAD 行注明 Phase 4A **不下载此组件**，LID 复用 `faster_whisper` 包内的 `silero_vad_v6.onnx`；sherpa 段补 `check_sidecar_tokenizers` 一句 |
| `tests/wb/test_asr_phase4a_routing_lid.py`（新增） | **53 条，13 组**（见第 3 节） |

**2. 三条硬约束（单测钉住的是工程约束，不是准确率）**

**① `compute()` 前必须有崩溃闸，这是进程级事实不是优化。** 实测采样点数 → 退出码：

| 采样点数 | 结果 |
| ---: | :--- |
| 0 / 1 / 2 / 8 / 16 / 40 / 50 / 64 | `EXIT=-1073741819`（`0xC0000005` 访问冲突，**进程当场死，Python 捕不到**） |
| 80 / 96 / 100 / 200 / 400 / 1600 | 正常返回 |

⇒ `MIN_SPEECH_SAMPLES = 1600`（0.1 s）是**崩溃闸**；`test_compute_is_never_called_below_the_crash_threshold` 断的是「调用次数为零」而不是「返回空串」——后者在真崩的环境里根本跑不到。

**② 单引擎机器必须 0 开销跳过 LID**（D4.3 原文）。判据是「LID 模块零调用」（monkeypatch `asr_router._detect` 记次数），不是「结果对不对」——后者在单引擎时恒等，测不出有没有白跑。

**③ `auto` 的语义变了，代价是必须给出零回归保证。** Phase 1–3 的 `auto` 是「跟着模型走」；Phase 4A 起 `auto` **同时拥有 engine 与 model**。零回归保证落在 `len(pool) <= 1` 这一支：连 LID 都不查，结论与旧语义逐字相同（`reason == "single_engine"`，`model` 字段原样保留）。

**3. 离线契约测试**

- **`tests/wb/test_asr_phase4a_routing_lid.py`，53 条 / 13 组**：①模块顶层懒加载 AST 守卫（`lid.py` + `asr_router.py`，`banned = {numpy, onnxruntime, sherpa_onnx, tokenizers}`）；②抽样窗口与聚合（三点摊到前/中/后、短素材只投一票、中粤优先、全欧多数票、分歧空串、欧语表读模块属性）；③崩溃闸（12 个过短长度零调用、阈值下界 ≥1600、单窗口异常吞掉）；④VAD 门控（跳过的窗口不进 `compute()`、纯 BGM 全跳 `reason="no_speech"`）；⑤安静降级（`model_missing` / `decode_failed` / `runtime_unavailable` / `inference_failed` / `audio_too_short` 全部不抛）；⑥会话释放（`gc.collect` 被走到）；⑦Auto 路由（手动优先、显式语种静态路由、单引擎零 LID、多引擎 LID、欧语→Parakeet、LID 空结论回退、LID 异常吞掉、LID 未下载跳过、缺目标引擎确定性回退、模型择优、**不污染输入**、`describe` 不写假保证）；⑧handler 端到端（引擎/模型/缓存键全吃路由后那一对、手动引擎仍报 `VALIDATION`、单引擎逐字同旧行为）；⑨`recommended_asr` 中英分流与 `report()` 既有键不变；⑩打包链（spec 接线、`check_sidecar_tokenizers` 空壳红/有 pyd 绿、构建脚本复用判据且无第二份 glob 字面、`lid_downloaded`）；⑪**池内兜底**（单引擎池切到池内、老用户配置不动、多引擎缺 LID/空结论/LID 异常三种场景都落在池内且 `lid_error` 精确可达、引擎未变但模型未下载时换同引擎模型）；⑫**降级提示透出**（`ctx.log` 真带 note、返回与缓存带 `routing_reason`/`routing_note`、未降级时不凭空塞空 `routing_note`）；⑬**正常路由不撒谎**（三引擎全下载时 `auto + large-v3-turbo + zh` 与经 LID→`en`→`parakeet` 的 `note` 均为空串、handler 返回值无 `routing_note`、日志不含「没下载」）。
- **夹具不用真写 GB 级文件**：`_fake_downloads` 只把 `models._files_ok` 的判据换成「目录在不在」。它是 `is_downloaded` / `downloaded_engines` / `resolve_for_use` 三条的**唯一判据点**，所以换掉的是判定实现而不是判定结果，路由层看到的仍是同一条真链路。实测这份取舍把整份用例从 `43 passed in 35.85s` 压到 `43 passed in 0.92s`。

**4. 宿主机真实读数**

**LID 真机三点抽样**（真权重：`tiny-encoder.int8.onnx` 12,937,772 B / `tiny-decoder.int8.onnx` 89,855,401 B / `tiny-tokens.txt` 816,730 B）：

| 素材 | 结论 | 三点 | 跳过 | 耗时 |
| :--- | :--- | :--- | ---: | ---: |
| `en_10m.wav` | `en` | 105s→en / 325s→en / 545s→en | 0 | 1.40 s |
| `zh_en_10m.wav`（中英混杂） | `zh` | 105s→zh / 325s→zh / 545s→zh | 0 | 1.03 s |
| `zh_bgm.wav`（带 BGM） | `zh` | 245s→zh（`speech_s=0.888`） | 2 | 0.68 s |

**Auto 路由真机决策**（`engine="auto"` / `model="large-v3-turbo"` / `language="auto"`，池 = 三引擎）：

| 素材 | `reason` | 最终 `engine` / `model` | `lid_used` | 路由总耗时 |
| :--- | :--- | :--- | :--- | ---: |
| `en_10m.wav` | `lid` | `parakeet` / `parakeet-tdt-0.6b-v3` | `True` | 2.184 s |
| `zh_en_10m.wav` | `lid` | `qwen3-asr` / `qwen3-asr-1.7b` | `True` | 1.463 s |
| `zh_bgm.wav` | `lid` | `qwen3-asr` / `qwen3-asr-1.7b` | `True` | 0.907 s |

日志逐字：`语种识别：en（105s→en / 325s→en / 545s→en，2.18s）`。**注意这台的实配 `models_root` 里一个 ASR 权重都没有**（`downloaded_engines == []`，`lid_ready == True`），所以上表是在「LID 用真权重 + 其余引擎放满足 `_files_ok` 的占位件」的夹具根上跑的——**LID 推理与聚合是真跑，只有"权重是否真下过"这一项被替换**。真机上池为空时 `route()` 返回 `reason="no_pool"`、`lid_used=False`，不替换、交给下游 `DEPENDENCY_MISSING`（已实测三素材同读数）。

**5. 门禁读数**

- `ruff check` 八个变更/新增 `.py`：`All checks passed!`；`ruff format --check --diff` 同范围：`8 files already formatted`。
- 回归：`test_asr_phase4a_routing_lid.py` + Phase 1/2/3 + `test_onboard.py` + `test_service_transcribe.py` + `test_privacy_scanner.py` + `test_transcriber.py` → **255 passed**。
- `scripts/asr_phase2_teeth.py`：**8 咬中 / 0 没牙**。

**6. 降级提示必须透出（D4.2 的落点）**

``route()`` 在目标引擎未下载时会写 ``note``（「目标引擎没下载，已按回退链降级；下载它可提升准确率」）。这个字段一度是死的：``describe()`` 与 ``transcriber`` 都没消费它，等于降级了却不说，用户只会觉得「怎么比上次差了」。现在两条路都通：

- ``asr_router.describe_with_note(decision)`` = ``describe()`` 的事实半句 + ``note`` 的建议半句，``transcriber`` 的 ``ctx.log`` 走这一条；
- ``make_transcribe_handler`` 的返回值与 ``write_cache`` 载荷 additive 追加 ``routing_reason``，``note`` 非空时再带 ``routing_note``。两个键都**不进 ``cache_key``**，老缓存读不到时按缺省处理，所以不影响命中判定。

**7. Phase 4A 明确没做的事**

- **没有前端**：`desktop/src/**` 一个字节未碰；能力控件、热词 UI、首启中英分流界面、全站 i18n 都留给 Phase 4B。
- **没有下载器接线**：`lid-whisper-tiny` 在登记表里，但 Phase 4A 不新增它的下载入口 UI（`lid_downloaded` 只是把现状暴露给前端）。
- **没有改 `parakeet.py`**、没有改 `rpc_baseline.txt`、没有改任何字节锁文件。
### 7.10 Phase 4B 落地记录（前端：能力驱动控件 + 热词 + QC 第 8 类 + 全站 i18n）

**1. 改动面（硬边界）**

只动 `desktop/src/**`：12 个文件修改 + 3 个文件新增。后端 `video_workbench/**`、`scripts/**`、
`tests/wb/rpc_baseline.txt` 与全部字节锁文件**零改动**（`git status --porcelain -- video_workbench scripts tests bili_scribe` 现读为空）。

| 文件 | 性质 |
|---|---|
| `desktop/src/pages/asr-capabilities.ts` | 新增，纯逻辑（不 import React、不碰 DOM、不发 RPC） |
| `desktop/src/pages/onboard-asr.ts` | 新增，纯逻辑 |
| `desktop/src/pages/subtitle-logic.ts` | 改（+122）：`engine` / `hotwords` 进 `buildTranscribeStartParams`；QC 辅助函数 |
| `desktop/src/pages/subtitle/TranscribeDialog.tsx` | 改：引擎选择 + 本次热词覆盖 |
| `desktop/src/pages/settings/AsrSettingsSection.tsx` | 重写：引擎下拉 + 能力驱动禁用 + 热词编辑区 |
| `desktop/src/components/AsrModelManager.tsx` | 重写：按引擎分组 + 伴生组件 + LID 提示 + 向导推荐 |
| `desktop/src/pages/OnboardPage.tsx` | 改：把 `app.onboard` 顶层 `recommended_asr` 原样透传 |
| `desktop/src/pages/SubtitlePage.tsx` | 改：QC 面板本地化 + 按 kind 筛选 + 行内黄标 |
| `desktop/src/panels/SubtitleTablePanel.tsx` / `subtitle-menu.ts` | 改：行内黄标 |
| `desktop/src/i18n/zh-CN.ts` / `en-US-pages.ts` | 改（各 +94） |
| `desktop/src/styles/business-pages.css` / `onboard.css` | 改（+122 / +39），只用 `tokens.css` 语义变量 |
| `desktop/src/tests/asr-phase4b.mjs` | 新增，自包含断言 runner |

**2. 六条设计取舍（为什么不是别的写法）**

1. **能力读不到就不禁用**。`parseAsrCapabilities` 在载荷里完全没有 `capabilities` 字段时返回 `null`，
   调用方据此把「设备 / 精度」保持可点；单个布尔键缺失同样按「可用」处理，只有后端**显式**给 `false` 才禁用。
   理由：宁可多给一个可能无效的控件，也不能因为读不到字段就把真正能用的下拉锁死。
2. **`auto` 引擎的聚合方向是反的**。能力开关取**并集**（池里 Whisper 能用 GPU ⇒ 设备下拉在这一档必须可点），
   热词上限取**最严**（任一 `hard_cut` 即按 `hard_cut` 拦）。两者方向不同，因为一个问「能不能用」，一个问「最坏会怎样」。
3. **热词是两层上限，不是一层**。配置层 50 条 / 500 字是硬拦（后端会 `VALIDATION`）；引擎侧再按
   `hotwords_limit_kind` 分三种后果：`hard_cut`（Qwen3 超限会**截断音频**）与配置层同样硬拦，
   `slow_down`（Parakeet）与 `best_effort`（Whisper）只提示。字符数口径取 `len(", ".join(cleaned))`，
   **不是各词长度之和** —— 否则界面上刚好 500、到后端变 548。
4. **伴生组件不单独成行**。主行用 `total_approx_label` / `total_bytes_on_disk`（含伴生），伴生只作一行紧凑说明；
   单独成行会把「一个模型」切成两块，用户会以为要下两次。
5. **`recommended_asr.reason` / `note` 结构上不进计划对象**。`parseRecommendedAsr` 的返回类型里根本没有这两个键，
   向导文案全部由 `onboardReasonKey(engine)` 派发到字典键。后端多返回多少中文都不会漏到英文界面。
6. **向导列表必须按推荐顺序投影**。`projectOnboardRows` 严格按 `plan.primary → plan.alternatives` 排，
   「推荐」标记与主按钮高亮都挂在 `plan.primary` 上。后端 `SPECS` 的顺序是 Whisper 在前、Parakeet 在中、
   Qwen3 在后，用 `rows.filter((row) => wanted.includes(row.name))` 会保留那个顺序、把 `large-v3-turbo` 顶到
   第一位 —— 界面于是把「推荐」贴在了一个后端根本没推荐的模型上，zh-CN / en-US 两边都错。
7. **显式引擎下绝不能把模型留空**。后端 `transcribe_start` 取
   `payload.get("model") or cfg.transcribe.model or DEFAULT_MODEL`，空模型会落回全局那份（默认
   `large-v3-turbo`），而 `_resolve_engine` 对「模型不属于所选引擎」直接抛 `WBError("VALIDATION")` ——
   后端**不会替前端挑模型**。所以弹窗只在全局模型确实属于该引擎时才提供「跟随全局」，否则必须落到
   `pickDefaultModelForEngine`（优先已下载，一个都没下才退到列表第一个）；设置页切引擎时在**同一次**
   `app.settings.put` 里一并改 `model`，并通过 `settingsVersion` prop 让模型管理区重读，避免上下两块高亮不同步。
8. **`auto` 档不做引擎侧硬拦**。聚合出来的是「池里最严的那一份」（含根本没下载的 Qwen3 `hard_cut`），
   而后端 `core/transcriber.py:_hotwords_for` 会按**实际落点引擎**安全裁剪、不会截断音频。拿最严值去锁死
   一个只装了 Whisper / Parakeet 的英文用户是纯误伤 —— `auto` 下超限只给 `asr.hotwords.warn.auto` 提示；
   只有用户显式选中 `qwen3-asr` 时才按 20 词 / 100 字硬拦。
9. **引擎侧文案必须印该引擎自己的上限**。`HotwordsLimitState` 因此带 `engineMaxItems` / `engineMaxChars`
   （引擎没声明条数上限时回落到配置层 50 / 500）。计数条与 `blocked.global` 用配置层那对，
   `blocked.engine` 与 `warn.*` 用引擎那对 —— 否则会出现「超过该引擎上限（50 词 / 500 字），当前 21 词」
   这种自相矛盾。
10. **禁用原因只出现一次**。选中纯 CPU 引擎时，`device` 与 `compute_type` 两行原本各贴一遍完全相同的
    说明；现在 `engineNote` 只在 `settings-asr__note` 出现一次，禁用行本身不再重复整句。
11. **「设为当前模型」必须与「切引擎」互为镜像**。`resolveEngineForSelectedModel(currentEngine, modelEngine)`
    是 `resolveSettingsModelForEngine` 的**反方向**：换模型时若配置里是显式引擎、而这个模型属于另一个引擎，
    必须在**同一次** `app.settings.put` 里一并写 `engine`，否则配置落进同一个「显式引擎 + 异引擎模型」的坏态。
    只补一边等于没补 —— 这是首轮返修漏掉的对称面，二轮补齐并由 F01–F03 钉住。
12. **热词计数条印当前生效引擎的真实上限**。显式引擎一律用 `engineMaxItems` / `engineMaxChars`
    （引擎侧那一对恒 ≤ 配置层那一对），只有 `auto` 回到 50 / 500；否则「建议不超过 20 词」正下方会印
    `3 / 50 词`，自相矛盾。计数条与「保存热词」放进同一行左右分布，按钮保持内容宽度，不拉满整卡宽。
13. **顶部算力胶囊必须与实际会跑的引擎自洽**。选了 Qwen3 / Parakeet 这类纯 CPU ONNX 引擎时
    `control.deviceEnabled === false`，而硬件探测读到的是全局 device（可能是 cuda）——
    在「纯 CPU ONNX、不使用 GPU」的说明上方印 `Compute cuda` 是自相矛盾，所以强制显示 `cpu`。
14. **QC 的 `unaligned_words` 不渲染后端 `message`**。那条 message 是不带数字参数的固定中文句，
    与前端 `label` + `hint` 讲的是同一件事：留着就是 zh-CN 两份正文、en-US 直接漏中文。
    其余七类仍保留 message（它们带具体数字，字典里没有）。
15. **筛选芯片用短标签**。`QcKindMeta` 因此多一个 `chipKey`：只有 `unaligned_words` 登记了更短的
    `.chip` 词条（`QC_CHIP_KINDS`），其余回落 `labelKey` —— 纯逻辑层不查字典，所以登记名单必须与字典一一对应。
    同时 `large-v3-turbo` 的 label 从「推荐」改成「通用」，不再与向导主推项的「推荐」徽标撞车；
    已经是当前模型的行不再叠第二枚徽标（`默认 + 推荐` 同行打架）。
16. **QC 只留一个名字**。二轮给 `unaligned_words` 配的短芯片词条（`chipKey`）与卡片标题撞成双命名，
    三轮直接把 `label` 改成与芯片同一句（`估算词时间` / `Estimated words`）并**删掉 `chipKey` 整套机制**
    —— 两个键存同一句话比一个长标题更糟。`QcKindMeta` 因此退回 `{labelKey, hintKey}`。
17. **筛选片选中态用 `--accent`，不是 `--ember`**。`--ember` 只留给告警语义；选中一枚筛选片不是告警。
    同时删掉 `unaligned_words` 标题的橙色覆盖：同级 `Warning` 卡片标题颜色必须一致。
18. **向导推荐块用中性浅框 + 一行标题**。`--accent` 左竖条是「当前默认」模型卡的语义，推荐块紧挨在它上方，
    同一条竖条会把两个语义撞在一起；改成 `border: 1px solid var(--line)` 并加 `onboard.asr.recommendHeading`。
    理由与 `cpuSlow` 只讲**为什么这台机器命中这一档**（语言环境 + 硬件 / 运行时内存峰值），
    严禁复读下方模型行 note 里的速度口径（`1:1 实时` / `极速`）。
19. **「设为默认」只有一个标签**。已下载与未下载走的是同一个 `useModel`，原先却分裂成
    `Use This` / `Set as Default`；统一后 `asr.manager.useThis` 词条两侧一并删除。
20. **热词超限不截断音频**。原文案写成「超出会截断音频」是错的：后端 `_hotwords_for` 只是把超出上限的
    热词丢弃，音频文件本身不动。文案改成「只有前 N 词 / M 字参与识别，多出的会被丢弃」。
21. **原生复选框的默认蓝不在本仓色板里**，是全站唯一一处漏进来的硬色；`accent-color: var(--accent)`
    让浏览器用自己的强调色画勾选态，颜色真源仍是 tokens.css。
22. **算力徽标一律大写**（`CPU` / `CUDA`）：小写 `cpu` 看着像只读状态值，不像算力档位。
23. **右缘成一条垂线**：`.asr-manager__lid` 水平内边距改成与 `.asr-manager__row` 相同的 `var(--gap-4)`，
    动作簇补 `margin-left: auto; flex: 0 0 auto;`；热词卡 `padding-inline` 从 `.styles__card` 默认的
    `--gap-4` 改成与 `.settings-asr__row` 相同的 `--gap-3`（差出的 4px 就是「保存热词」右缘比上方下拉靠左一截的来源）。

**3. 热词三态（与后端 `hotwords: list[str] | str | None` 一一对应）**

| 界面状态 | 发出去的参数 | 后端语义 |
|---|---|---|
| 文本域留空 | `null` | 沿用配置里那份 |
| 文本域有内容 | `string[]` | 覆盖成这一份 |
| 勾了「本次不用热词」 | `[]` | 显式清空（配置那份不会再补回来） |

`null` 与 `[]` 在后端是两件事，`buildTranscribeStartParams` 只在调用方**真的给了数组**时才发数组。
弹窗**绝不**写 `app.settings.put`：弹窗里的选择只作用于本次请求，改全局是设置页的事。

**4. QC 第 8 类 `unaligned_words`**

- kind 的名称与说明走字典（`subtitle.qc.kind.<kind>.label` / `.hint`，未知 kind 走 `.unknown`），
  后端 `message`（中文原文、带具体数字）作为明细行保留 —— 既有 7 类的显示行为因此**只增不减**。
- 级别语气由 `qcLevelTone` 统一：`error → danger`、`warn → warn`（那条黄标）、`info → muted`。
- 行内黄标由 `hasUnalignedWordsFlag` 判定，与后端 `_has_unaligned_words` 同源（段级或词级 `qa_flags`）。
- **已知残留限制**：en-US 下 `message` 仍是中文。那是后端产出的字符串，前端在不改后端的前提下无法参数化，
  因此英文界面会出现「英文标题 + 中文明细」的混排。这一条**没有**被解决，如实登记。

**5. 实测（命令原文 + 结果）**

```bash
# 仓库根
py -3 scripts/check_colors.py --root desktop/src --list
#   → [check_colors] OK：<repo>/desktop/src 没有硬编码颜色（tokens.css 除外）；EXIT=0

# desktop/
npm run typecheck          # tsc -p tsconfig.json --noEmit；EXIT=0
npm run build              # vite build ✓ built；EXIT=0（build:electron 的 tsc 亦通过）
node scripts/verify-pure-logic.mjs   # passed=58 failed=0 / VERDICT PASS；EXIT=0（证明既有纯逻辑无回归）
node src/tests/asr-phase4b.mjs       # passed=91 failed=0 total=91 / VERDICT PASS；EXIT=0
```

**6. 新增判据 `desktop/src/tests/asr-phase4b.mjs` 覆盖什么**

- **A 组（49 条）**：`asr-capabilities` / `onboard-asr` / `subtitle-logic` 的纯函数行为，含
  `parseAsrCapabilities` 的 null 语义、`aggregateCapabilities` 的并集 / 最严方向、
  `splitHotwords` 与后端同源且**不截断**、两层热词上限的边界（50 条 / 500 字 / 501 字 / `hard_cut`）、
  `buildTranscribeStartParams` 的三态与向后兼容、QC 八个 kind 的元数据 / 筛选 / 段 id 提取。
- **B 组（4 条）**：zh-CN ↔ en-US 键集合 100% 对称；Phase 4B 的 70+ 个键两侧都在且非空；
  en-US 侧这些键不含汉字；语义键（`onboardReasonKey` / `asrEngineLabelKey` / `qcKindMeta`）
  产出的键真的存在于字典里 —— 这一条拦的是「纯逻辑吐出一个字典里没有的键」。
- **C 组（5 条）**：AST 裸中文闸。用 `ts.createSourceFile` 只扫字符串字面量 / 模板片段 / JsxText，
  **注释天然不在扫描域**（AGENTS.md 要求的口径）。冻结白名单只有 `Showcase.tsx` 与
  `components/M2AcceptancePanel.tsx`（既有 `#/showcase` 陈列页的历史存量，不在 Phase 4B 范围）。
  自证三条：① 合成样本必须被命中；② 两个冻结文件必须被数出 > 0（恒返回 0 的扫描器看起来像全绿）；
  ③ 本次改过的 12 个文件必须真的在扫描域里（目录遍历漏子树会让整组变成恒真）。
- **D 组（3 条）**：`TranscribeDialog.tsx` 的字符串字面量里不得出现 `app.settings.put`；
  既有 8 个 testid 与新增 3 个 testid 都在；参数必须走 `buildTranscribeStartParams` 而不是手搓载荷。
- **E 组（15 条，AGY 审码返修判据）**：
  - `pickDefaultModelForEngine` 优先已下载；`resolveDialogModelForEngine` 穷举 3×4×3 组合断言「结果永远属于
    所选引擎、且留空只发生在全局模型属于该引擎时」；`resolveSettingsModelForEngine` 切 `auto` 返回 `null`。
  - `projectOnboardRows` 在 zh-CN / en-US 两份真实推荐下首项必为 `plan.primary`；**E08 是牙齿**：
    同一批数据用旧的 `rows.filter(includes)` 写出来首项是 `large-v3-turbo`，证明这条判据拦的正是那个缺陷。
  - `evaluateHotwords` 的 `engineMaxItems` / `engineMaxChars`（Qwen3 20/100、Whisper 回落 50/200、
    读不到 caps 回落 50/500）；21 词在显式 qwen3 下被拦且提示数字是 20 而不是 50；
    `isAuto: true` 时不锁死、只给 `warn.auto`；`auto` 仍按 50/500 硬拦；`warnKind` 四种取值各归其位。
  - LID 体积文案不含 `40 MB`（后端 `model_catalog.py` 的 `lid-whisper-tiny` 是 103.6 MB）。
- **F 组（14 条，二轮 + 三轮返修判据）**：
  - `resolveEngineForSelectedModel`：`auto` / 空 / 已匹配 / 模型行无引擎 四种情况返回 `null`（含大小写空白归一）；
    显式引擎 + 异引擎模型必须返回那个引擎名。F03 是牙齿 —— 把它和 `resolveSettingsModelForEngine` 放在一起断，
    证明两个方向缺任何一边都会留下必报 VALIDATION 的组合。
  - **F04/F05（两轮写法相反，留意）**：二轮断言 `qcKindMeta` 吐 `chipKey` 且短芯片比 label 短；
    三轮因为「QC 只留一个名字」把 `chipKey` 整套删掉，这两条改成断言**不许再吐 `chipKey`、
    不许留第二份 `.chip` 词条、且标题短到一行放得下**（zh ≤ 8 字 / en ≤ 20 字符）。
  - `asr.model.large-v3-turbo.label` 不含「推荐」/ `Recommended` 且有替代说法；
    英文覆盖警告不含 `of them already have`；`companion.shared` 两侧都在且与 `ready` 是两句话。
  - F09 `cpuSlow` 必须同时出现「3.3 GB」与「运行时 / runtime」，且**不许**再出现 `1:1`（那是模型行 note 的口径）。
  - F10 向导理由不许复读模型行 note（`1:1` / `极速` / `very fast`），且必须提到界面语言或显卡。
  - F11 `asr.manager.useThis` 词条两侧都不许再存在（CTA 单一命名）。
  - F12 `onboard.asr.recommendHeading` 两侧都在。
  - F13 热词超限文案不许再出现「截断音频 / truncate the audio」，必须说清多出的热词被丢弃。
  - F14 引擎说明长度封顶（zh ≤ 32 字 / en ≤ 90 字符），压成一行。

**7. Phase 4B 明确没做的事**

- **没有改任何后端**：能力字段、路由、`qc()`、`recommended_asr` 都是 Phase 3 / 4A 已有的，前端只读。
- **没有把 en-US 下的 `message` 参数化**（见第 4 节那条残留限制）。
- **没有新增任何网络请求**：全部走既有 Named Pipe RPC，渲染进程 `connect-src 'none'` 未放宽。
- **没有 `git commit`**：交付后由独立审码 + 宿主机 smoke + 空白只读看图盲审。
- **AGY 首轮审码的 3 个 P1 + 2 个 P2 已全部返修**（向导推荐排序倒置、显式引擎留空模型必报 VALIDATION、
  引擎侧热词文案错印 50/500 且 auto 误锁非 Qwen3 用户、LID 体积 40 MB → 约 100 MB、纯 CPU 引擎两行重复说明），
  判据见上面的 E 组。
- **二轮（`useModel` 对称漏洞 + 实机截图看图盲审 7.3/10 的 4 组视觉 P1）已返修**：判据见 F 组。
- **三轮（真窗截图标注复核的 2 处渲染回归 + 第二轮盲审 8.3/10 的 7 处抛光）已返修**：判据见 F 组的 F04/F05/F09–F14。
  盲审只给到 7.3 分、未达 ≥ 9.0 收工线；**界面观感仍需宿主机重抓实机截图复审**，本轮全部改动只被
  纯函数断言 + tsc + 构建覆盖。
- **`npm run smoke` 在本次交付环境里没有跑通**：`build`（含 `build:electron` 的 tsc 与 vite build）全绿，
  但 Electron 启动阶段进程以 `SMOKE_EXIT=-2147483645`（`0x80000003`）退出 —— 该环境没有可用的桌面会话。
  这一条**按「没验证到」登记**，不是「已通过」。

- **AGY 宿主机最终验收补记（Phase 4B 已提交 `19fb6c9`）**：
  - 宿主机 `WB_PYTHON_EXE=<venv>/python.exe npm run smoke` 跑通真实 Electron + Python Sidecar Named Pipe（`smoke finished exit=0`）；
  - 宿主机 1280×860 实机截图 + 4 轮空白只读独立视觉盲审（7.3 → 8.3 → 8.8 → 清零最后 2 处隐藏文案回归：向导纯 CPU 引擎误称无显卡、`asr.hotwords.note.qwen3-asr` / `blocked.engine` 残留「截断音频」与 Qwen 行伴生说明双写），`asr-phase4b.mjs` **91/91** + `verify-pure-logic.mjs` **58/58** + `check_colors.py` **0 硬编码** + `test_privacy_scanner.py` **18/18** 全绿后已按精确 pathspec 提交。

### 7.11 Phase 4C 全量打包、验收脚本与冻结态双路多引擎实测

Phase 4C 在 `feat/asr-multi-engine`（`HEAD = 19fb6c9`）上完成 PyInstaller Sidecar、LGPL FFmpeg、Electron NSIS/便携 ZIP 全量出包与真权重冻结态双路自动路由闭环实测：

1. **全量出包（`scripts/build_desktop_release.py`）**：
   - `EXIT=0`（总耗时 `218.2s`：PyInstaller `81.7s` + `npm run package:release` `107.4s`）；
   - LGPL FFmpeg 三读数探针通过，`bin/` 仅 `ffmpeg.exe` + `ffprobe.exe`（`276.6 MB`）；
   - Sidecar 门禁全绿：`check_sidecar_sherpa`（`_sherpa_onnx.cp314-win_amd64.pyd` + `onnxruntime.dll`）、`check_sidecar_tokenizers`（`tokenizers.pyd`）、6 份提示词与中英双语 demo 素材逐字节一致、`--check ok=true`（`version=1.1.0`，`rpc=156`）、`av`/`av.libs`/`webview`/`pythonnet` 全部剔除；
   - 全发行面零 GPL 扫描 **0 命中**（`3900` 文件 / 3 个落点）；
   - 体积分项：`win-unpacked = 990.0 MB`、`app.asar = 17.4 MB`、`resources/sidecar = 371.2 MB`、`resources/ffmpeg = 276.6 MB`、`locales = 1.2 MB`（仅 `en-US.pak` + `zh-CN.pak`）；安装包 `Sublate-Setup-1.1.0-win-x64.exe`（`312.64 MiB` / `327.8 MB`）与便携版 `Sublate-1.1.0-win-x64-portable.zip`（`395.92 MiB` / `415.2 MB`）及 `SHA256SUMS.txt` 齐备。
2. **双轨打包验收（`scripts/accept_desktop_package.py --no-build`）**：
   - `VERDICT PASS (EXIT=0)`（耗时 `28s`）：覆盖打包配置冻结面、`app.asar` 零 `node_modules` / 零 `dev-junk`、随包 `sidecar` 逐文件一致（1935/1935）、`Sublate.exe --package-probe` 真窗 + Named Pipe RPC + `wb-media://` 206/403 + `app.demo.import` 幂等闭环 + `packaged-sidecar` + `ffmpeg_source=bundled`、MCP 腿 1/腿 2（12 工具、0 `publish.*`）、运行期 0 新增 TCP 监听、退出 0 孤儿进程、6 份真实用户配置 SHA256 零变动与 `~/.bili-scribe` 零新增文件。
3. **冻结态 `VideoWorkbenchSidecar.exe` 真权重双路自动路由闭环（Named Pipe JSON-RPC）**：
   - 隔离配置挂接本机真权重（`qwen3-asr-0.6b` + `qwen3-forced-aligner-0.6b` + `parakeet-tdt-0.6b-v3` + `lid-whisper-tiny` + `silero-vad`），直接拉起冻结态 `VideoWorkbenchSidecar.exe --sidecar-pipe`：
     - `app.onboard`：`ffmpeg_source="bundled"`、`demo_available=True`、`recommended_asr` 完整返回；`transcribe.models`：`lid_downloaded=True`、四引擎表齐备；
     - **中文 `demo_intro.mp4`（17.9 s）`engine="auto"`**：冻结态 Whisper-tiny LID 3 票命中 `zh`（`1.79s`）→ 自动路由 `qwen3-asr / qwen3-asr-0.6b` → 阶段 1 Qwen3-ASR 识别并释放内存 → 阶段 2 伴生 ForcedAligner（冻结态 Rust `tokenizers.pyd` + `_sherpa_onnx.cp314-win_amd64.pyd` + `onnxruntime.dll`）对齐并释放 → 产出 **2 段 / 56 词 / 0 未对齐 / 0 QC error**（端到端 `27.9s`）；
     - **英文 `demo_intro_en.mp4`（15.4 s）`engine="auto"`**：冻结态 Whisper-tiny LID 3 票命中 `en`（`1.20s`）→ 自动路由 `parakeet / parakeet-tdt-0.6b-v3` → 产出 **3 段 / 31 词 / 0 QC error**（端到端 `6.25s`）；
     - `app.shutdown` 干净退出（`sidecar_rc=0`）。
4. **D8 全仓工程回归读数**：
   - 不可变资产（`bili_scribe/**`、6 份提示词 txt、`core/summary/{roles,summarizer}.py`、`infra/notecache.py`、`tests/wb/rpc_baseline.txt`）自 `merge-base(main, HEAD)` 起 `LOCKED_DIFF_COUNT=0`；
   - 单进程全量 `pytest tests/wb -q`：**`3361 passed, 119 skipped, 4 failed`**（`238.35s`，仅 4 条既有缺 Playwright 的 `test_summary_error_display.py` 变异测试失败，0 新增失败）；
   - `THIRD_PARTY_NOTICES.md` 已完整登记 `sherpa-onnx`、`onnxruntime`、`tokenizers`、Parakeet / Qwen3-ASR / ForcedAligner / Whisper-tiny LID / Silero VAD 与双语 demo 素材。

---

## D8｜全阶段终验门禁（Definition of Done）

1. **端到端业务闭环**：
   - Whisper / Parakeet-TDT-v3 / Qwen3-ASR 三引擎均完成「下载（含取消/续传/校验）→ 转录（含取消与缓存命中/热词失效）→ `transcript.json` 词级时间戳落盘 → `subtitle_split` 智能断句 → `qc()` 质检回显 → SRT/ASS 导出」真实闭环；
   - Auto 模式覆盖：单引擎 0 开销跳过 LID、多引擎 3 点抽样路由（中/混杂→Qwen3，纯英→Parakeet，缺引擎静默降级）。
2. **合规与打包门禁**：
   - `scripts/accept_desktop_package.py` 全绿，打包产物全目录零 GPL 二进制扫描 0 命中；
   - `THIRD_PARTY_NOTICES.md` 完整登记新运行时与模型许可；
   - 中英文双语首启向导演示闭环实测通过。
3. **全仓工程回归**：
   - `.venv/Scripts/python.exe -m pytest tests/wb -q` 单进程全绿；
   - `.venv/Scripts/ruff.exe check .` 与 `format --check --diff .` 通过；
   - `desktop/` 下 `npm run typecheck`、i18n 字典校验、E2E / `npm run smoke` 全绿；
   - 不可变锁定资产（`bili_scribe/**`、6 份提示词 txt、vendored 锁定文件）`git diff` 零变动。
