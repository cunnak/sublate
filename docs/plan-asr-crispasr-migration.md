# 分阶段施工计划：Sublate ASR 全站统一迁移至 CrispASR

> 制定日期：2026-12-17  
> 设计真源：[decisions-asr-crispasr-migration.md](decisions-asr-crispasr-migration.md)（Q1–Q8 全部拍板）  
> 作业纪律：[AGENTS.md](../AGENTS.md) · `~/.agents/team.md`（编码派 DSH，规划/独立审查/实测验收与打回留 AGY 主控；每批确认后本地 `git commit`，未确认不堆下一批）

---

## 一、范围与明确不做（Non-Goals）

- **目标平台**：Windows x64（Electron 桌面壳 + PyInstaller 零 GPL Sidecar）。
- **核心范围**：
  1. 新增 CrispASR 按需底座管理器（Vulkan 36.4 MiB / CPU 9.55 MiB / CPU-legacy 8.99 MiB，多源回退、断点续传、SHA256、离线导入、Vulkan 探活与自动降级 CPU 保险丝）；
  2. 全站模型目录切换为 CrispASR GGUF/GGML 体系（Qwen3 1.7B/0.6B + 伴生 ForcedAligner + Parakeet-v3 + Whisper `large-v3-turbo-q5_0`/`base` + 必选 0.84 MiB Silero VAD + 按需/复用 LID）；
  3. 统一推理执行引擎（单进程封装 `crispasr.exe`、Whisper `tokens[]` 逐字时间戳合成、Qwen3 Silero VAD + `--context` 热词、原生 LID 置信度过滤、阶段进度与 `kill_tree` 取消）；
  4. 彻底退役 `faster-whisper`、`ctranslate2`、`sherpa-onnx`、`onnxruntime`、`tokenizers` 与 1.1 GB `cuda_installer`；
  5. 设置页/首启向导/模型管理/旧残留一键清理横幅/全站中英 i18n 更新 + 视觉盲审；
  6. Sidecar 依赖瘦身、打包门禁替换、`THIRD_PARTY_NOTICES.md` 与冻结态真机闭环验收。
- **明确不做**：
  - 不触碰 `bili_scribe/**`、6 份字节锁定提示词 `video_workbench/resources/prompts/*.txt`、vendored 锁定文件（`core/summary/{roles,summarizer}.py`、`infra/notecache.py`）；
  - 不启用 `crispasr --server`（坚守零 TCP 端口红线）；
  - 不做 macOS / Linux 底座适配（留给后续跨平台阶段）；
  - 不改字幕编辑器、智能断句算法本体、翻译与总结业务。

---

## 二、文件映射与 `anti-entropy` 处置清单

| 模块 / 路径 | 处置方式 | 说明 |
| :--- | :--- | :--- |
| `video_workbench/infra/crispasr_runtime.py`（新增） | 新增 | 底座规格（v0.8.60 Vulkan/CPU/CPU-legacy SHA256）、多源断点续传下载、本地 zip 导入、Vulkan `--diagnostics` 探活、降级状态读写 |
| `video_workbench/infra/model_catalog.py` / `models.py` | 重写 | 5 主模型 + 3 伴生组件（GGUF/GGML）、统一单文件 HTTP 断点续传 + 多源回退 + SHA256 + 手动导入 + 旧目录扫描与清理 |
| `video_workbench/workers/asr_engines/crispasr.py`（新增） | 新增 | 统一 CrispASR 执行器（Whisper/Parakeet/Qwen3 公共封装、`tokens[]` UTF-8 合并与 DTW 逐字时间戳、Silero VAD、热词、阶段进度、Vulkan 崩溃降级重试） |
| `video_workbench/workers/asr_engines/lid.py` | 重写 | 改为调用 `crispasr.exe -dl --lid-full-recording` + 过滤 `p < 0.75` 噪声窗，优先复用已下 `base` |
| `video_workbench/workers/asr_engines/{whisper,parakeet,qwen3,qwen3_aligner,onnx_utils}.py` | **`delete-first`** | 彻底删除旧引擎实现与 4 步 ASCII 短路径补丁 |
| `video_workbench/core/cuda_installer.py` | **`delete-first`** | 彻底删除 1.1 GB `cublas/cudnn` 下载解压逻辑 |
| `video_workbench/infra/resources.py` | 精简改造 | 删除 `CUDA_WHEELS` / DLL 挂载代码；硬件探测改接 `crispasr_runtime`，保持 `HardwareSummary` 8 键契约兼容 |
| `video_workbench/config.py` / `core/asr_router.py` / `core/transcriber.py` / `core/onboard.py` | 改造 | 配置枚举与旧值平滑兼容（`faster-whisper`→`whisper`、`cuda`→`auto`、旧模型别名）；首启合并底座下载进模型下载 |
| `video_workbench/app/service.py` / `tests/wb/rpc_baseline.txt` | 改造 + additive | 新增 6 条 `runtime.*` / `model.import` / `legacy.*` RPC；`transcribe.cuda.install` 留薄兼容壳（`compat-exception`） |
| `desktop/src/pages/asr-capabilities.ts` / `onboard-asr.ts` / `OnboardPage.tsx` / `AsrSettingsSection.tsx` / `AsrModelManager.tsx` / `TranscribeDialog.tsx` / `i18n/*` / `styles/*` | 改造 | 硬件底座卡、移除 `compute_type`、两档设备、首启合并为 4 步、旧残留清理横幅、本地导入入口、全站中英同步 |
| `requirements-wb.txt` / `video_workbench_sidecar.spec` / `video_workbench.spec` / `scripts/accept_desktop_package.py` / `scripts/build_desktop_release.py` / `.github/workflows/build-windows.yml` / `THIRD_PARTY_NOTICES.md` | 瘦身 + 换门禁 | 踢出 5 个旧原生库；替换 sherpa/tokenizers 门禁为 CrispASR 净包与零 GPL 门禁 |
| 14 份涉及旧引擎/CUDA 的 `tests/wb/*.py` + `scripts/asr_phase2_teeth.py` | 迁移 / 清理 | 退役旧引擎专用用例，新增 CrispASR 底座/下载/时间戳/VAD/热词/LID/残留清理与打包门禁测试 |

---

## 三、分批施工路线（每批独立可验、确认后再 `git commit`）

### Batch 1｜CrispASR 底座管理器 + 单文件多源下载器 + 纯 CPU 实测补录

- **分工路由**：DSH `trae-cn/deepseek-v4.1-flash-max` 编写代码与离线单测；AGY 主控独立审码并在宿主机补跑 10 MB CPU 版实测 + Vulkan/CPU 双底座活体探活验证。
- **核心交付**：
  1. 新增 `video_workbench/infra/http_download.py`（纯标准库/requests 单文件 HTTP 流式下载：多源 URL 依次回退、`Range` 断点续传、实时字节进度回调、秒级取消、强制 SHA256 校验、校验失败删 `.part` 并报错、支持环境变量镜像与预留第二镜像位）；
  2. 新增 `video_workbench/infra/crispasr_runtime.py`（v0.8.60 三变体元数据与 SHA256、`models_root/runtimes/crispasr/<variant>/` 原子解压安装、本地 `.zip` 导入校验、`--diagnostics` 活体探活解析独显/核显、`vulkan_unhealthy` 熔断降级至 9.55 MiB CPU 版逻辑）；
  3. 宿主机补跑 10 MB `crispasr-windows-x86_64-cpu.zip` 实测（`qwen3-asr-1.7b` / `0.6b` / `parakeet` / `large-v3-turbo-q5_0` 真实 CPU RTF），回填 `docs/decisions-asr-crispasr-migration.md` D6；
  4. 新增 `tests/wb/test_crispasr_runtime.py`（覆盖多源回退、断点续传、SHA256 损坏拒绝、本地 zip 导入、`--diagnostics` 解析、Vulkan 探活失败自动降级 CPU）。
- **端到端验收命令**：
  - `ruff check` + `ruff format --check --diff` 变更文件 0 告警；
  - `.venv/Scripts/python.exe -m pytest tests/wb/test_crispasr_runtime.py -q` 全绿；
  - 宿主机真盘验证：`crispasr_runtime` 分别校验导入/探活 Vulkan 版与 CPU 版，并验证模拟 Vulkan 崩溃自动触发 CPU 降级闭环。

---

### Batch 2｜新模型目录、CrispASR 统一推理引擎、词级时间戳与原生 LID

- **分工路由**：DSH `trae-cn/deepseek-v4.1-flash-max` 编码；AGY 主控独立审码 + 宿主机真权重三模型子进程闭环实测。
- **核心交付**：
  1. 升级 `video_workbench/infra/model_catalog.py` 与 `models.py`：
     - 切换为 D2.1 的 5 主模型 + 3 伴生组件（`qwen3-forced-aligner-0.6b`、`silero-vad`、`lid-whisper-tiny`），落盘目录 `models_root/crispasr/<id>/`；
     - 接入 `http_download` 多源回退 + 断点续传 + SHA256 + `import_local_model()`；
     - 新增 `scan_legacy_models(models_root)` 与 `clean_legacy_models(models_root)`（精准限定旧目录 `faster-whisper / parakeet / qwen3-asr / lid / cuda`，绝不碰 `crispasr/` 或 `runtimes/`）；
     - 保留共享伴生引用计数卸载与老模型名别名映射（`tiny`→`base`、`small/medium/large-v3`→`large-v3-turbo`）。
  2. 新增 `video_workbench/workers/asr_engines/crispasr.py`：
     - 统一驱动 Whisper / Parakeet / Qwen3（固定 `stdin=DEVNULL`、`--lid-backend off`、显式本地 `-m`/`-vm`/`-am`）；
     - **Whisper `tokens[]` DTW 逐字时间戳合成器**（处理 UTF-8 拆分空字节 token、拉丁子词合并、CJK 逐字保留、单调无重叠钳制）；
     - Qwen3 强制前置 0.84 MiB Silero VAD + `--context`（≤ 20 词 / ≤ 100 字）；Parakeet 声明 `supports_hotwords=False`；
     - stderr 阶段日志解析 + 温和进度推进 + 首次 Vulkan 预热提示 + 取消走 `kill_tree` + Vulkan 运行期崩溃自动熔断重试 CPU。
  3. 重写 `video_workbench/workers/asr_engines/lid.py`：改用 `crispasr.exe -dl --lid-full-recording` + 过滤 `p < 0.75` 噪声窗 + 优先复用已下 `base`。
  4. 新增 `tests/wb/test_crispasr_engine.py`（含中/日/英混排 Whisper `tokens[]` 空字节拼接边界、Qwen3 VAD 强制参数与热词上限、Parakeet 无热词、LID 噪声窗过滤与 `base` 复用、旧残留扫描安全边界）。
- **端到端验收命令**：
  - `ruff check` + `ruff format --check --diff` 全绿；
  - `.venv/Scripts/python.exe -m pytest tests/wb/test_crispasr_engine.py tests/wb/test_models.py -q` 全绿；
  - 宿主机真权重实测：3 个模型族（Qwen3 1.7B + Aligner + Silero、Parakeet-v3、Whisper `large-v3-turbo-q5_0` 中/日/混杂）跑通真实 `asr_worker` 子进程 → `normalize_segments` → `subtitle_split` → `subtitles.qc()` 全部 0 error / 0 overlap；真机验证中文目录与 `zh_bgm.wav` 原生 LID 判出 `zh`。

---

### Batch 3｜彻底退役旧引擎/CUDA 12、服务/RPC/路由/首启接线与后端全量回归

- **分工路由**：DSH `trae-cn/deepseek-v4.1-flash-max` 编码与旧测试迁移；AGY 主控独立审码 + 单进程全量 `pytest tests/wb` 验收。
- **核心交付**：
  1. **退役清理（`delete-first`）**：删除 `workers/asr_engines/{whisper,parakeet,qwen3,qwen3_aligner,onnx_utils}.py`、`core/cuda_installer.py`、`scripts/asr_phase2_teeth.py`；清理 `infra/resources.py` 的 `CUDA_WHEELS` / DLL 挂载与 `asr_worker.py` 的旧重导出。
  2. **配置与路由接线**：
     - `config.py`：`ASR_ENGINES` 更新并向后兼容旧值（`faster-whisper`→`whisper`、`cuda`→`auto`、忽略已移除的 `compute_type` 而不报错）；
     - `core/asr_router.py` / `core/transcriber.py` / `core/onboard.py`：下载任意模型自动串联确保 CrispASR 底座就绪；更新首启 `recommended_asr`（填 Batch 1 实测 CPU RTF，移除独立 CUDA 步骤）；`cache_key` 纳入 `crispasr` 引擎与权重指纹。
  3. **RPC 接线**：
     - `app/service.py` + `tests/wb/rpc_baseline.txt`：注册 `transcribe.runtime.status` / `install` / `import`、`transcribe.model.import`、`transcribe.legacy.scan` / `clean`；`transcribe.cuda.install` 改为薄转发至 `transcribe.runtime.install`；`transcribe.hardware` 保留老键并 additive 增底座/Vulkan 状态。
  4. **测试迁移**：更新 14 份受影响测试文件（移除 `faster_whisper`/`sherpa_onnx`/`CUDA_WHEELS` 死桩，转为 CrispASR 契约与兼容锁）。
- **端到端验收命令**：
  - `ruff check` + `ruff format --check --diff` 全仓三面全绿；
  - 锁定文件 `git diff -- bili_scribe video_workbench/resources/prompts video_workbench/core/summary/roles.py video_workbench/core/summary/summarizer.py video_workbench/infra/notecache.py` 必为空；
  - 单进程独占 `.venv/Scripts/python.exe -m pytest tests/wb -q` 全绿（含 `test_privacy_scanner.py` 0 违规、`test_sidecar_pipe.py` RPC 基线全过）。

---

### Batch 4｜前端设置页 / 首启向导 / 模型管理 / 旧残留清理横幅与视觉盲审

- **分工路由**：DSH `trae-cn/minimax-m4` 编写前端与 i18n；独立空白只读 `trae-cn/minimax-m4` 看图盲审（≥ 9.0 分收工）；AGY 主控跑真 Electron + Named Pipe 端到端业务闭环验收。
- **核心交付**：
  1. `desktop/src/pages/asr-capabilities.ts` & `onboard-asr.ts`：同步新能力矩阵（全系 `supportsGpu=true`、`supportsComputeType=false`、Parakeet `supportsHotwords=false`、2 档 Whisper、兼容 `faster-whisper`）。
  2. `desktop/src/pages/settings/AsrSettingsSection.tsx`：
     - 硬件卡升级为「推理底座与显卡加速」（展示 Vulkan 显卡名 / CPU 模式 / 未安装、切换或重装底座、手动导入本地 `.zip`）；
     - 移除「计算精度」下拉；设备下拉改为「自动（优先显卡加速）/ 仅 CPU」；引擎下拉保持 4 项。
  3. `desktop/src/components/AsrModelManager.tsx`：
     - 顶部接入老残留清理横幅（检测到旧目录显示体积 + 二次确认「清理释放空间」）；
     - 模型下载行自动兼容「底座 + 模型」聚合进度，支持「手动导入本地模型文件」与镜像切换。
  4. `desktop/src/pages/OnboardPage.tsx`：精简为 4 步（合并底座下载进「语音模型」步骤，移除独立 CUDA 步骤）。
  5. `desktop/src/pages/subtitle/TranscribeDialog.tsx`：同步最新引擎/热词能力提示（选中 Parakeet 时明确提示不支持热词，零空壳控件）。
  6. 全站 `desktop/src/i18n/zh-CN.ts` / `en-US-pages.ts` 100% 键对称、0 裸中文、0 硬编码色值；更新前端纯逻辑断言套件 `desktop/src/tests/asr-phase4b.mjs`（或重命名为 `asr-crispasr.mjs`）。
- **端到端验收命令**：
  - `scripts/check_colors.py --root desktop/src --list` → 0 硬编码颜色；
  - `npm run typecheck` + `npm run build` + `node scripts/verify-pure-logic.mjs` + 前端 ASR 单测全绿；
  - 宿主机 `npm run smoke` + 真 Electron 窗口 1280×860 截图（zh-CN + en-US，设置页/向导/残留清理横幅/转录弹窗）→ 空白只读 `minimax-m4` 盲审 ≥ 9.0/10；
  - 真业务闭环：触发「导入本地模型/底座 → 改设置回读 → 点击清理旧残留确认 → 目录真实删除与横幅消失 → 发起真实 CrispASR 转录落盘与回显」。

---

### Batch 5｜Sidecar 依赖大瘦身、打包门禁/CI/合规更新与冻结态终验

- **分工路由**：AGY 主控直接执行或协同 DSH 改 spec/CI；AGY 宿主机完成全量出包、体积对比与冻结态双路业务闭环终验。
- **核心交付**：
  1. 从 `requirements-wb.txt`、`video_workbench_sidecar.spec`、`video_workbench.spec` 剔除 `faster-whisper`、`ctranslate2`、`sherpa-onnx`、`onnxruntime`、`tokenizers`，精简 `hiddenimports` 为 `video_workbench.workers.asr_engines.crispasr` / `.base` / `.lid`；
  2. 更新 `scripts/accept_desktop_package.py`、`scripts/build_desktop_release.py`、`.github/workflows/build-windows.yml`：移除旧 sherpa/tokenizers 门禁，新增 `check_sidecar_crispasr_clean()`（验证无旧引擎残留、无 `crispasr.exe` 偷渡进主包、零 GPL 扫描 0 命中）；
  3. 更新 `THIRD_PARTY_NOTICES.md`、`CHANGELOG.md` 与 `docs/decisions-asr-crispasr-migration.md` 终验体积/耗时读数；
  4. 清理隔离环境旧依赖后跑通完整构建与冻结态验收。
- **端到端验收命令**：
  - `.venv/Scripts/python.exe scripts/build_desktop_release.py` → `EXIT=0`，记录 Sidecar 解压体积与 NSIS 安装包相对 `v1.2.0` 的真实净减 MB 数；
  - `.venv/Scripts/python.exe scripts/accept_desktop_package.py` 全绿 + 零 GPL 扫描 0 命中；
  - 冻结态 `VideoWorkbenchSidecar.exe` 真机端到端跑通：`auto` 路由（英文→Parakeet、中文+BGM→Qwen3+Aligner+Silero VAD、日语→Whisper `large-v3-turbo-q5_0`）+ 字幕断句 + `qc()` 0 报错 + 取消杀进程树 + 完整单进程 `pytest tests/wb -q` 全绿。

---

## 四、风险与止损检查点

1. **Batch 1 实测止损**：若 `crispasr-windows-x86_64-cpu.zip` 在纯 CPU 机上运行 `qwen3-asr-1.7b-q4_k` 极慢（RTF > 1.5），在首启向导无显卡检测分支自动把推荐默认从 `1.7b` 降档为 `0.6b`（仍保留同屏一键切 `1.7b`），绝不让无显卡用户踩坑。
2. **国内网络波动**：`hf-mirror.com` 实测连续下载大文件偶发限速/断流，Batch 1 的 `http_download.py` 必须把连接/读超时、指数退避重试、`Range` 续传与多源回退做成一等能力，不靠单次裸下载碰运气。
3. **测试隔离**：全量 `pytest tests/wb` 严守单进程独占；UI 截图仅落 `tmp_path`，交差前确认 `git status` 无 `docs/screenshots/**`。
