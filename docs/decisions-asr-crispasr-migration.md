# 决策档案：Sublate 全站 ASR 推理底座统一迁移至 CrispASR

> 制定日期：2026-12-17  
> 协作模式：`grill` 两轮对齐（Q1–Q8 全部拍板，4 档深挖）+ 两轮 Windows x64 隔离实测  
> 前置基线：`v1.2.0`（`ab3f495`，Electron + PyInstaller 零 GPL Sidecar，`rpc_baseline = 156`）  
> 取代关系：本决策档取代 [decisions-asr-multi-engine.md](decisions-asr-multi-engine.md) 中的多引擎运行时架构（`faster-whisper` / `ctranslate2` / `sherpa-onnx` / 1.1 GB `cuda_installer`）；保留其产品层多模型分工思想（Qwen3 中文主力 + Parakeet 英文/欧语主力 + Whisper 日韩/全语种兜底 + 自动路由 + 独立热词 + 字幕 QC 契约）。  
> 关联文档：[AGENTS.md](../AGENTS.md) · [plan-asr-crispasr-migration.md](plan-asr-crispasr-migration.md) · [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)

---

## D0｜核心目标、全仓红线与旧资产退役边界（`anti-entropy`）

### 0.1 核心目标（已拍板，不再重聊）

1. **四维平衡**：速度、可维护性、主安装包体积（+0 MB，且因踢出旧推理库净瘦身）、硬件物尽其用（NVIDIA / AMD / Intel 核显通吃 Vulkan，无显卡自动降级 CPU）。
2. **单一推理底座**：全站 Whisper、Parakeet-TDT-0.6B-v3、Qwen3-ASR（1.7B / 0.6B + 隐式伴生 ForcedAligner-0.6B）、VAD、语种识别（LID）**全部统一由按需下载的 `CrispASR`（MIT 协议）驱动**。
3. **一步到位退役旧引擎**：彻底移除现网 `faster-whisper`、`ctranslate2`、`sherpa-onnx`、`onnxruntime`、`tokenizers` 与 1.1 GB `cuda_installer`（`nvidia-cublas-cu12` + `nvidia-cudnn-cu12`），不留双轨推理维护负担。

### 0.2 全仓不可触碰红线

- **MIT 协议 / 零 GPL 二进制**：主安装包及所有按需下载底座严禁夹带 GPL/AGPL 组件（已核查 CrispASR Windows 版 `THIRD_PARTY_NOTICES.txt`，零 GPL，`espeak-ng` 未编入、`libgomp` 仅 Linux）；须登记入 `THIRD_PARTY_NOTICES.md` 并通过零 GPL 扫描门禁。
- **零 PyTorch 进主包**、**零 TCP 端口**（仅走 Named Pipe RPC，绝不启用 `crispasr --server`）、渲染进程保持 `connect-src 'none'`（所有下载仅在 Python Sidecar 侧发生）。
- **锁定资产禁碰**：严禁修改 `bili_scribe/**`、6 份字节锁定提示词 `video_workbench/resources/prompts/*.txt` 及 vendored 锁定文件（`core/summary/{roles,summarizer}.py`、`infra/notecache.py`）。
- **子进程禁私自联网**：`crispasr.exe` 严禁触发隐式自动下载；所有模型、Aligner、VAD、LID 路径均由 Sublate 统一管理、校验 SHA256 并以本地绝对路径显式传入，调用时固定 `stdin=DEVNULL`、不传 `--auto-download`、转录时传 `--lid-backend off`。

### 0.3 `anti-entropy` 三层退役判定

| 分类 | 适用对象 | 处置规则 |
| :--- | :--- | :--- |
| **`delete-first`（内部直接删除）** | `workers/asr_engines/{whisper,parakeet,qwen3,qwen3_aligner,onnx_utils}.py`、旧 `lid.py` 的 sherpa 实现、`core/cuda_installer.py` 的 1.1 GB wheel 下载、`infra/resources.py` 的 `CUDA_WHEELS` / `cuda_dll_search_path` / `register_cuda_dll_dirs`、`requirements-wb.txt` 与 `spec` 中的 5 个旧原生依赖（`faster-whisper`、`ctranslate2`、`sherpa-onnx`、`onnxruntime`、`tokenizers`，全仓实查非 ASR 模块 0 引用）、`scripts/asr_phase2_teeth.py` 等旧引擎专用死代码与测试 | 同批迁移调用方并彻底删除，不留僵尸回退腿 |
| **`compat-exception`（窄兼容边界）** | `tests/wb/rpc_baseline.txt` 中的 `transcribe.cuda.install`；用户 `config.yaml` 里可能残留的 `engine: "faster-whisper"`、`device: "cuda"`、`compute_type: "float16"`、`model: "tiny"/"small"/"medium"/"large-v3"` | `transcribe.cuda.install` 保留为薄兼容壳转发至新底座安装；旧配置字段加载时平滑映射，不报错、不炸老用户配置 |
| **`confirmation-first`（用户持久化磁盘文件）** | 老用户 `models_root/` 下已存在的 `faster-whisper/`、`parakeet/`、`qwen3-asr/`、`lid/`、`cuda/` 目录（可能占 3–5 GB） | **绝不自动删除**；新版权重落盘至独立目录 `models_root/crispasr/`，底座落盘至 `models_root/runtimes/crispasr/`；仅在设置页给出温和横幅提示体量，经用户显式点击二次确认后才清理 |

---

## D1｜统一底座分发、Vulkan 探活与 CPU 自动降级保险丝

### 1.1 锁定版本与官方资产（`CrispStrobe/CrispASR v0.8.60`，MIT）

> 实查 `CrispStrobe/CrispASR` Release `v0.8.60`（2026-12-15）：

| 变体 | 资产文件名 | 压缩包体积 | SHA256 | 适用场景 |
| :--- | :--- | ---: | :--- | :--- |
| **Windows Vulkan（首选）** | `crispasr-windows-x86_64-vulkan.zip` | 38,215,129 B（36.4 MiB） | `2cc6efa693eb5bec9cc9bce2d46f4c9e88c6af8d851b571d1f2839358fccdb3d` | 本机存在可用 Vulkan GPU（NVIDIA / AMD / Intel 核显通吃） |
| **Windows CPU（降级/无卡）** | `crispasr-windows-x86_64-cpu.zip` | 10,014,052 B（9.55 MiB） | `fb8627056e18729c10128e542eb64792ccf77083c2a4f66a14999b37f1d19cbb` | 无可用 GPU、Vulkan 探活失败或用户强制选 CPU（需 AVX2） |
| **Windows CPU Legacy（兜底）** | `crispasr-windows-x86_64-cpu-legacy.zip` | 9,424,919 B（8.99 MiB） | `4b07de82322b5ab40d73e5376a59217867658bab17e11fe5c0eda07d5ca28f34` | 老旧无 AVX2 处理器（`cpu` 版因非法指令退出时兜底） |

- **安装目录结构**：`<models_root>/runtimes/crispasr/<variant>/`（解压前先校验 zip 的 SHA256，解压至临时目录并验证 `crispasr.exe` 与核心 DLL 齐全后原子切换，避免半截损坏）。
- **版本标记文件**：同目录写入 `runtime.json`（记录 `version`、`variant`、`sha256`、`probe_ok`、`gpu_devices`、`probed_at`）。

### 1.2 Vulkan 探活与“自动切 10 MB CPU 版”保险丝

1. **安装前硬件预判**：
   - 检查 `vulkan-1.dll`（Windows 系统目录）及常见 GPU 枚举（无需依赖 `nvidia-smi`，支持 AMD / Intel 核显）；有可用显卡默认优先拉取 `vulkan` 变体（36.4 MiB），无显卡或用户设置 `device == "cpu"` 直接拉取 `cpu` 变体（9.55 MiB）。
2. **安装后活体探活（双闸门）**：
   - **闸门 1（设备枚举）**：运行 `crispasr.exe --diagnostics`（超时 15s，`stdin=DEVNULL`），解析 `registered devices` 中的 `gpu`（独显优先，如 `Vulkan0`）与 `igpu`（核显次之，如 `Vulkan1`）名称及显存。
   - **闸门 2（运行期崩溃保险丝）**：实测已知 CrispASR Vulkan 版在异常显卡驱动上**不会自己退回 CPU**。因此当 Vulkan 版在 `--diagnostics` 返回非零/无 Vulkan 设备、或首次真实推理因 Vulkan 驱动报错退出时：
     - 将 `runtime.json` 标记 `vulkan_unhealthy = true` 并记录错误摘要；
     - 若本地尚未安装 `cpu` 变体，自动下载 9.55 MiB 的 `cpu` 变体（或当用户已在离线态无法下载时明确给出“切至 CPU 版 / 手动导入 CPU zip”引导）；
     - 切到 `cpu` 变体自动重试当前转录一次，并在日志与设置页硬件卡明确告知“已自动切换为 CPU 底座”。
3. **Vulkan 首次着色器预热提示**：
   - 首次在新显卡驱动上运行 Vulkan 推理有 ~6–15 秒一次性着色器编译耗时，之后秒开。转录阶段文案在首次 Vulkan 推理时明确提示“首次显卡加速需预热约 6–15 秒，后续将秒开”。

---

## D2｜模型目录收敛、伴生组件与多源下载兜底（Q1 / Q2 / Q5）

### 2.1 模型与伴生组件总表（全实查文件名、字节数与 SHA256）

所有新版权重统一存放于 `<models_root>/crispasr/<model_id>/`，与老目录彻底物理隔离：

| 类型 | 模型 ID | 逻辑族（`engine`） | 上游仓库 | 权重文件名 | 实查体积 | SHA256 | 许可证 |
| :--- | :--- | :--- | :--- | :--- | ---: | :--- | :--- |
| **主模型** | `qwen3-asr-1.7b` | `qwen3-asr` | `cstr/qwen3-asr-1.7b-GGUF` | `qwen3-asr-1.7b-q4_k.gguf` | 1,607,208,832 B（1.50 GiB） | `c63ddb13133829495c8317f5135b2b3a81dd5e4c5f9e3691f5e18c1b87ed8626` | Apache-2.0 |
| **主模型** | `qwen3-asr-0.6b` | `qwen3-asr` | `cstr/qwen3-asr-0.6b-GGUF` | `qwen3-asr-0.6b-q4_k.gguf` | 669,367,968 B（638 MiB） | `968e5695eaa8a6cafa2da1e080869072fdba8f3509c4b8dc1f489d519629bc91` | Apache-2.0 |
| **主模型** | `parakeet-tdt-0.6b-v3` | `parakeet` | `cstr/parakeet-tdt-0.6b-v3-GGUF` | `parakeet-tdt-0.6b-v3-q4_k.gguf` | 417,894,912 B（399 MiB） | `addef407ab841eef45739e78920fd8c00e63f78eaa823c490e600e0ab58080a1` | CC-BY-4.0 |
| **主模型** | `large-v3-turbo` | `whisper`（兼容 `faster-whisper`） | `ggerganov/whisper.cpp` | `ggml-large-v3-turbo-q5_0.bin` | 574,041,195 B（547 MiB） | `394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2` | MIT |
| **主模型** | `base` | `whisper`（兼容 `faster-whisper`） | `ggerganov/whisper.cpp` | `ggml-base.bin` | 147,951,465 B（141 MiB） | `60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe` | MIT |
| **隐式伴生** | `qwen3-forced-aligner-0.6b` | `qwen3-asr` | `cstr/qwen3-forced-aligner-0.6b-GGUF` | `qwen3-forced-aligner-0.6b-q8_0.gguf` | 985,594,624 B（940 MiB） | `539df5dd0fe1721e378ac13bfac9a26b1260dafb62d892c518c1f21244762636` | Apache-2.0 |
| **必选伴生** | `silero-vad` | `vad`（全系共用） | `ggml-org/whisper-vad` | `ggml-silero-v5.1.2.bin` | 885,098 B（0.84 MiB） | `29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf` | MIT |
| **按需隐藏** | `lid-whisper-tiny` | `lid` | `ggerganov/whisper.cpp` | `ggml-tiny.bin` | 77,691,713 B（74 MiB） | `be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21` | MIT |

- **Whisper 收口（Q2 = B，Q5 = A）**：仅暴露 `base`（141 MiB，极速/试跑）与 `large-v3-turbo`（547 MiB `q5_0`，主力全语种/日韩兜底）。
- **老模型名平滑映射**：配置里若残留 `tiny` → 映射 `base`；`small` / `medium` / `large-v3` / `large` / `large-v2` / `turbo` → 映射 `large-v3-turbo`。
- **伴生引用计数延续**：`qwen3-forced-aligner-0.6b` 由 `1.7b` 与 `0.6b` 共享；`silero-vad`（0.84 MiB）由全部 5 个主模型共享，只要盘上仍有任一可用主模型即不卸载。
- **首启推荐**：中文界面（`zh-CN`）默认推荐 `qwen3-asr-1.7b`（含伴生 Aligner + Silero VAD，总约 2.42 GiB），同屏提供 `qwen3-asr-0.6b` 与 `large-v3-turbo`；英文界面（`en-US`）默认推荐 `parakeet-tdt-0.6b-v3`（仅 400 MiB，极速），同屏提供 `large-v3-turbo`。

### 2.2 国内可达性与多源回退下载策略（Q1 = A + 预留第二镜像位）

1. **单文件 HTTP 流式下载器（摆脱 `huggingface_hub` 重依赖隐患，保留断点续传）**：
   - 每个模型和底座都只有 1 个单文件（`.gguf` / `.bin` / `.zip`），统一使用带 `Range: bytes=<offset>-` 断点续传、实时字节进度回调、可秒级取消的纯 HTTP 下载器（`.part` 临时文件 → 校验完整 SHA256 → 原子 `os.replace`；校验失败自动删除坏文件并报错）。
2. **多源回退链**：
   - **GGUF / Whisper / VAD 模型**：按 `transcribe.model_mirror` 排序尝试，并支持显式环境变量 `HF_ENDPOINT` 覆盖与配置预留第二镜像位 `extra_mirrors`（随时可接入自托管 Release / ModelScope 镜像）：
     - 默认 `mirror`：`https://hf-mirror.com/...` →（可选第二镜像位）→ `https://huggingface.co/...`；
     - `official`：`https://huggingface.co/...` → `https://hf-mirror.com/...`。
   - **CrispASR 底座压缩包（36.4 MiB / 9.55 MiB）**：
     - 支持多源 URL 列表：用户显式镜像环境变量 `WB_CRISPASR_MIRROR` / 配置预留镜像位 → 国内常见加速源 / GitHub Releases 官方直链（`https://github.com/CrispStrobe/CrispASR/releases/download/v0.8.60/...`）；所有源均受同一份硬编码 SHA256 约束，绝不信任未过校验的第三方镜像字节。
3. **离线/强墙手动导入兜底**：
   - 设置页提供「手动导入本地底座（`.zip`）」与「手动导入模型文件（`.gguf` / `.bin`）」入口（走既有 `fs.pick` 文件选择 + Sidecar 本地校验 SHA256 与落盘），彻底兜底无外网环境。

---

## D3｜推理调用协议、时间戳归一、热词、LID 与进度条（Q6 / Q8 + 实测硬坑）

### 3.1 必须钉死的 6 条工程硬约束（均由隔离实测证伪/证实）

1. **绝对禁止子进程隐式联网**：
   - 每次拉起 `crispasr.exe` 必须：`stdin=subprocess.DEVNULL`、不传 `--auto-download`、固定传 `--lid-backend off`（LID 单独走显式调用）、`-m <abs_model>`、`-vm <abs_silero_bin>`、`-am <abs_aligner>`（Qwen3 时）。
2. **Whisper 逐字时间戳必须从 `tokens[]` 合成，禁止裸读 `words[]`**：
   - 实测 CrispASR Whisper JSON 的 `words[]` 按空格切词，中文/日语整句会被折叠成 1 个大词；而 `tokens[]` 带有毫秒级 DTW 时间戳（`-dtw large.v3.turbo` / `-dtw base`）。
   - 解析器对 Whisper 必须遍历 `tokens[]`：跳过特殊控制 token（`[_...]`）、将多字节拆分导致的空串/残缺字节 token 的起始时间向后合并到完整字符、合并连续无前导空格的拉丁子词、逐字保留 CJK/假名/谚文并挂接紧邻闭标点，最后经 `normalize_segments()` 统一单调无重叠钳制，确保喂通 `subtitle_split.py` 与 `subtitles.py:qc()` 0 报错。
   - Parakeet 与 Qwen3+Aligner 读 `words[]`（Qwen3 拉丁词缺前导空格时在相邻拉丁词间自动补前导空格）。
3. **Qwen3 强制前置 0.84 MiB Silero VAD + `--context` 热词 + `20 词 / 100 字` 上限（Q8）**：
   - 实测 `-vm webrtc` 会将 255s 纯 BGM 全判为人声并复读 9 遍热词；`-vm ggml-silero-v5.1.2.bin` 100% 消除纯音乐复读。
   - Qwen3 走 `--context`（绝不走 `--hotwords`，后者会吐英文引导句）；实测 ≤ 40 词（251 字）正常对齐、80 词（519 字）尾段 56 字全部丢词级对齐，因此延续 **`hotwords_max_items=20` / `hotwords_max_chars=100`** 硬上限（`hard_cut`）。
   - 实测 CrispASR 下 **Parakeet 不消费 `--hotwords` 或 `--context`**，其能力矩阵诚实标记 **`supports_hotwords=False`**，杜绝空壳控件。
   - Whisper 热词走 `--prompt`（`supports_hotwords=True, hotwords_best_effort=True, hotwords_max_chars=200`）。
4. **原生 LID 必须过滤低置信度噪声窗口（Q8）**：
   - 仅当 `engine == "auto"`、`language == "auto"` 且本地已下载 ≥ 2 个模型族时触发（单模型族 0 秒跳过）。
   - 调用 `crispasr.exe --backend whisper -m <lid_model> --lid-model <lid_model> --lid-full-recording -dl -f <audio.wav>`；解析 stderr 每窗 `crispasr[lid]: detected '<lang>' (p=<conf>)`，**丢弃 `p < 0.75` 的纯音乐/静音噪声窗**后按原聚合规则（含任一高置信 `zh`/`yue` 票即归 `zh`，全欧语取多数票）决策。
   - **零冗余模型复用**：若本地已下载 Whisper `base`（141 MiB），直接复用它作 LID 模型（零额外下载）；否则按需下载 `lid-whisper-tiny`（74 MiB `ggml-tiny.bin`）。
5. **进度条与强制取消（Q6 = A）**：
   - 单次整片调用 `crispasr.exe`（不再人为切段重起进程），解析 stderr 阶段日志（「加载模型」→「检测人声段」→「语音识别与对齐」→「生成字幕」）并结合音频时长/已用时间做温和进度估算（首次 Vulkan 附加 6–15s 预热提示）。
   - 取消按钮保持 `0.3s` 轮询 + `kill_tree(proc.pid)` 半秒内强杀整个子进程树（含 `asr_worker` 与 `crispasr.exe`），立刻释放显存并清理半截 `transcript.json`。
6. **中文路径原生兼容**：
   - 已实测 `crispasr.exe` 在中文目录 + 中文文件名（`-f` / `-m` / `-of` 全中文）下 `rc=0` 正常输出，彻底移除 `onnx_utils.ascii_safe_path` 四步短路径/临时复制退让。

---

## D4｜退役旧 CUDA、RPC 契约与设置/向导 UX 收口（Q3 / Q4 / Q7）

### 4.1 1.1 GB CUDA 退场与 RPC 契约（Q3 = 1A + 2A）

1. **彻底删除 1.1 GB CUDA 12 下载与挂载代码**（`CUDA_WHEELS`、`cuda_installer.py` 的 wheel 下载解压逻辑、`cuda_dll_search_path`）。
2. **新增清晰底座与清理 RPC**（全部 additive 登记进 `tests/wb/rpc_baseline.txt`）：
   - `transcribe.runtime.status`：返回底座安装状态、变体（`vulkan` / `cpu` / `cpu-legacy` / `none`）、版本、探测到的 GPU 列表（独显+核显）、健康状态、是否需要首次预热提示。
   - `transcribe.runtime.install`：按硬件自动（或按参数指定 `variant: "auto" | "vulkan" | "cpu"`）提交下载+校验+解压+探活任务，Vulkan 探活失败自动降级 CPU。
   - `transcribe.runtime.import`：校验并导入用户本地选择的 CrispASR `.zip` 底座包。
   - `transcribe.model.import`：校验并导入用户本地选择的 `.gguf` / `.bin` 模型文件。
   - `transcribe.legacy.scan`：只读扫描 `models_root` 下旧引擎/旧 CUDA 残留目录与总字节数。
   - `transcribe.legacy.clean`：经用户显式确认后删除旧残留目录并返回释放字节数。
3. **向后兼容壳**：
   - `transcribe.cuda.install` 留在 `rpc_baseline.txt` 中，内部直接薄转发至 `transcribe.runtime.install(variant="auto")`，不破坏历史 RPC 基线守卫。
   - `transcribe.hardware` 保留全部既有键名（避免破坏老测试与 `HardwareSummary`），并 additive 追加 `runtime_ready`、`runtime_variant`、`vulkan_gpus`、`backend_mode`（`vulkan` / `cpu`）等新字段；`cuda_ready` 字段在语义上映射到「GPU 加速底座已就绪」（供既有底栏/摘要平滑过渡，前端新文案统一使用「显卡加速 / Vulkan」而非「CUDA」）。

### 4.2 首启向导与设置页收口（Q3 = 2A，Q4 = A，Q7 = 1A + 2A）

1. **首启向导（合并一步，Q3 = 2A）**：
   - 原来独立的「安装 1.1 GB CUDA 库」步骤从向导流程中移除（5 步精简为 4 步：FFmpeg → 语音模型 → AI 总结配置 → 完成）；
   - 用户在「语音模型」步骤点下载任意模型时，后端自动检查 CrispASR 底座是否就绪，未就绪则**在同一条下载任务里先自动拉取 36.4 MiB Vulkan 底座（无显卡或探活失败自动切 9.55 MiB CPU 底座）再下载模型**，聚合展示统一进度条。
2. **设置页控件收口（Q7 = 1A + 2A）**：
   - **顶部「推理底座与显卡加速」卡片**：显示当前 CrispASR 底座版本、加速模式（如 `Vulkan · RTX 4060` / `Vulkan · Radeon 780M` / `CPU`）、一键「重新检测」「安装/切换底座（Vulkan ↔ CPU）」「导入本地压缩包」。
   - **「识别引擎」下拉**：保留 4 项（`自动选择 / Qwen3 / Parakeet / Whisper`），配置值中 `whisper` 为新规范名，读取旧配置 `faster-whisper` 时自动平滑归一化（或保留 `faster-whisper` 别名兼容不报错）。
   - **「设备」下拉**：改为 **`自动（优先显卡加速）/ 仅 CPU`**（配置文件旧值 `cuda` 读取时平滑视为 `auto` / 显卡优先）。
   - **移除「计算精度（compute_type）」下拉**：GGUF 量化精度由模型文件固定，界面不再展示废控件；配置文件旧键静默保留不报校验错。
   - **全系能力更新**：3 个模型族的 `supports_gpu` 全部变为 **`True`**、`supports_compute_type` 全部变为 **`False`**；热词能力：`qwen3-asr`（`True, hard_cut, 20/100`）、`parakeet`（`False`）、`whisper`（`True, best_effort, 200 chars`）。
3. **老用户残留清理横幅（Q4 = A）**：
   - 进入设置页时静默调用 `transcribe.legacy.scan`；若检测到旧目录（`faster-whisper/`、`parakeet/`、`qwen3-asr/`、`lid/`、`cuda/`）总大小 > 0，在模型管理区顶部展示一条温和横幅：“检测到 X.X GB 旧版语音引擎残留文件，新版已不再使用”，配「清理释放空间」按钮（点击后二次确认再调 `transcribe.legacy.clean`，绝不后台偷删）。

---

## D5｜Sidecar 打包大瘦身与门禁更新

1. **依赖剔除**：从 `requirements-wb.txt`、`video_workbench_sidecar.spec`、`video_workbench.spec` 中移除 `faster-whisper`、`ctranslate2`、`sherpa-onnx`、`onnxruntime`、`tokenizers`（全仓已核查非 ASR 模块 0 处引用）。
2. **安装包净瘦身**：`VideoWorkbenchSidecar/_internal` 预计净减少 ~95–100 MB 解压体积（NSIS 安装包净减 ~35–45 MB），且彻底消除 Windows ML `system32\onnxruntime.dll` 抢注崩溃与 `av`/PyAV 残留隐患。
3. **门禁替换**：
   - `scripts/accept_desktop_package.py`、`scripts/build_desktop_release.py`、`.github/workflows/build-windows.yml`：移除 `check_sidecar_sherpa` / `check_sidecar_tokenizers` 及旧 `import onnxruntime; import sherpa_onnx` 校验；替换为 **`check_sidecar_crispasr_clean()`**（断言 Sidecar 含 `video_workbench.workers.asr_engines.crispasr`、且**不包含** `ctranslate2` / `sherpa_onnx` / `onnxruntime` / `faster_whisper` / `crispasr.exe`——底座必须按需下载不进主包）与零 GPL 扫描。
   - 更新 `THIRD_PARTY_NOTICES.md`：移除退役项，登记 CrispASR（MIT）、ggml / whisper.cpp（MIT）、Silero VAD（MIT）、cstr GGUF 权重源与原始上游模型许可（Apache-2.0 / CC-BY-4.0 / MIT）。

---

## D6｜两轮隔离实测一手基线汇总（未动主仓）

> 测试环境：Windows x64 / RTX 4060 Laptop 8 GB + AMD Radeon 780M 核显，`CrispASR v0.8.60` Vulkan 版（`Temp/asr-cuda-poc/`），全部零 CUDA 下载。

| 实测项 | 模型与参数 | 素材 | 实测耗时 / RTF | 关键结果与结论 |
| :--- | :--- | :--- | :--- | :--- |
| **Qwen3 1.7B 纯识别** | `q4_k`（1.50 GiB） | 60s `zh_en_10m` | 6.81s（8.8x） | 显存 +2.9 GB，中英混杂极准 |
| **Qwen3 1.7B + Aligner** | `q4_k` + `q8_0`（940 MiB） | 60s `zh_en_10m` | 12.58s（4.8x） | 显存 +3.2 GB，0 崩溃，逐字毫秒对齐 |
| **Qwen3 1.7B + Aligner + Silero VAD** | `q4_k` + `q8_0` + `silero v5.1.2`（0.84 MiB） | 300s `zh_bgm` | **10.09s（RTF 0.0336）** | **255s 纯 BGM 0 幻觉**，169 词，`split_qc` 0 error / 0 warn |
| **Qwen3 + WebRTC VAD（反例）** | 同上 `-vm webrtc` + 3 热词 | 300s `zh_bgm` | 30.77s | **失败**：纯 BGM 复读热词 9 次 → **严禁使用 webrtc** |
| **Qwen3 热词压力上限** | Silero VAD + `--context`（0/3/10/20/40/80 词） | 300s `zh_bgm` | 10.1–12.7s | ≤40 词（251 字）169 词全对齐；**80 词（519 字）尾段 56 字 `words=0`** → 锁 `20 词 / 100 字` |
| **Parakeet-TDT-0.6B-v3** | `q4_k`（399 MiB） | 60s `en_10m` | **1.92s（31.3x）** | 显存 +1.6 GB，原生逐字时间戳；实测不支持热词 |
| **Whisper `large-v3-turbo-q5_0`** | `q5_0`（547 MiB）+ `-dtw` + Silero VAD | 60s `zh_en` / 300s `zh_bgm` / `ja.wav` | **3.77s / 4.77s / 1.94s** | 日语 100% 准确、中英 6/6 全中、`qc()` 0 error；须读 `tokens[]` 而非 `words[]` |
| **Whisper `large-v3-turbo-q8_0`** | `q8_0`（874 MiB）+ `-dtw` + Silero VAD | 同上 3 素材 | 4.62s / 5.23s / 2.43s | 比 `q5_0` 大 300 MiB、慢 15–20%，且 `zh_en` 自动语种翻车成英文 → 选 `q5_0` |
| **原生 LID + 置信度门控** | `ggml-base.bin` `-dl --lid-full-recording` | `en_10m` / `zh_bgm` / `ja.wav` | 0.86s / 1.77s / 0.89s | 裸结果 `zh_bgm` 误判 `la(0.296)`；滤掉 `p < 0.75` 后 4/4 全中 `zh(0.96–0.997)` |
| **中文路径兼容** | 全中文目录与文件名（`-f`/`-m`/`-of`） | 15s `zh_sp_15` | 1.02s | `rc=0`，JSON 正常写出，无需 ASCII 短路径退让 |
| **10 MB CPU 版 · Parakeet-v3** | `crispasr-windows-x86_64-cpu.zip`（9.55 MiB）+ `q4_k`（4 线程） | 60s `en_10m` | **7.39s（RTF 0.1232）** | 纯 CPU 8.1x 实时，零 GPU 依赖 |
| **10 MB CPU 版 · Qwen3-1.7B + Aligner** | 同上 + `q4_k` + `q8_0` + Silero VAD（4 线程） | 300s `zh_bgm` / 30s `zh_en` | **22.17s（RTF 0.0739）/ 15.77s（RTF 0.5257）** | 纯 CPU 仍快于实时约 1.9x（比旧 ONNX CPU 快近 2 倍），远低于 RTF 1.5 止损线，无显卡机无需降档 |
| **10 MB CPU 版 · Whisper `turbo-q5_0`** | 同上 + `q5_0` + `-dtw` + Silero VAD（4 线程） | 60s `zh_en` | **89.31s（RTF 1.4885）** | 纯 CPU 较慢（符合 809M Whisper 预期）；有 Vulkan 显卡时仅 3.77s（23.7x 提速） |

> **Batch 1 补录结论**：10 MB 纯 CPU 底座在无独显笔记本（Ryzen 7 8845H，4 线程）上 `Qwen3-ASR 1.7B + ForcedAligner` 密集双语实测 RTF **0.5257**（快于实时），远优于止损线（RTF ≤ 1.5），首启中文推荐维持 `Qwen3-ASR 1.7B` 并标注真实 CPU 耗时参考即可。

---

## 九、Batch 5 最终瘦身与冻结态实测验收补录（2026-12-18）

在独立隔离的纯净 `build-venv`（仅含 `third_party/bili-scribe/requirements.txt` + 瘦身后 `requirements-wb.txt`，零退役 ASR 包）中完成全量发行构建与真机端到端验收：

### 1. 发行包实测瘦身读数（`build/accept/phase2_s3/release-size-report.json`）

| 指标 | 迁移前基线 | Batch 5 实测 | 净变化 |
| --- | --- | --- | --- |
| `resources/sidecar`（S1 十进制 MB 基线） | 415.9 MB | **240.5 MB**（229.4 MiB / 1,289 文件） | **-175.4 MB（-42.2%）** |
| `desktop/sidecar`（迁移前实盘旧 Sidecar） | 354.0 MiB（1,935 文件） | **229.4 MiB（1,289 文件）** | **-124.6 MiB（-35.2%，-646 文件）** |
| `Sublate-Setup-1.2.0-win-x64.exe`（NSIS 安装包） | — | **292.8 MB**（292,762,519 B） | 主包零内置 ASR 引擎 / 零 CUDA |
| `Sublate-1.2.0-win-x64-portable.zip`（便携包） | — | **366.2 MB**（366,165,932 B） | 同上 |
| GPL 全扫 + 反偷渡双门禁 | 0 命中 | **2,608 文件 0 GPL 命中；1,401 项 0 退役包 / 0 底座偷渡** | PASS |

### 2. 冻结态 `VideoWorkbenchSidecar.exe` 三家族真机端到端闭环（RTX 4060 Laptop Vulkan）

1. **`--check` 自检**：`ok=true`，`version=1.2.0`，162 条 RPC 完整注册；Named Pipe 4 字节帧头协议联通；6 个权重与 Vulkan 底座离线 SHA-256 导入全过。
2. **自动路由实测（热更新 `engine="auto"`、`language="auto"`，不重启）**：
   - 英文 20s → 自动路由 `parakeet`（`parakeet-tdt-0.6b-v3`，`reason=lid`），耗时 **2.90s**，35 词时间戳，`subtitles.qc()` 0 error。
   - 中文人声 30s → 自动路由 `qwen3-asr`（`qwen3-asr-1.7b` + ForcedAligner + Silero VAD，`reason=lid`），耗时 **8.24s**，101 词时间戳，`subtitles.qc()` 0 error。
   - 日语 `ja.wav` → 自动路由 `whisper`（`large-v3-turbo-q5_0`，`reason=lid`），耗时 **3.72s**，33 词时间戳，`subtitles.qc()` 0 error。
3. **纯 BGM 静音边界实测**：30s 纯 BGM 伴奏（无语音）+ Qwen3 + Silero VAD + 热词 `["中医院", "Sublate"]`，耗时 **2.49s**，正常收口为 0 段字幕（**0 热词幻觉**，修复了 CrispASR 在 VAD 过滤 0 语音退出 0 不落 JSON 时误抛 `PROCESS_FAILED` 的边界缺陷）。
4. **取消杀进程树实测**：120s 音频中途 `job.cancel`，任务干净落为 `canceled`，残留 `crispasr.exe` 进程数 **0**，Sidecar `app.shutdown` 退出码 **0**。
