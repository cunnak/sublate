# 决策记录：全局资源护栏与 v0.3.4 发版（阶段二）

> 依据：`task-resource-guardrails-v0.3.4.md`（阶段二任务书）+ 用户逐条拍板的 Q1–Q4。
> 回滚点：`1fabc49`（阶段二开工前基线，工作区干净）。

## 目标

1. 全仓库落地统一资源护栏：CPU 线程上限、进程低优先级、硬件编码开关、重型任务并发池。
2. 新增「转录设备」CUDA/CPU 单键切换 + 运行环境检测（原首次启动向导改名）+ 零 Python/零 pip 的 CUDA 运行时安装器。
3. 版本 0.3.3 → 0.3.4，重新打包并通过 `scripts/accept_frozen_package.py`，打 tag 发 Release（资产 `VideoWorkbench-0.3.4.zip`）。

## 已定（用户拍板）

- **Q1 = A**：`export_clip` 与 `burn_subtitle` 硬编码走硬件编码优先（`h264_nvenc` → `h264_amf` → `h264_qsv`），任何非取消类 `WBError` 运行时回退到受限线程的 `libx264`，全程低优先级。
- **Q2 = A**：`JobManager` 增加全局重型计算互斥池（默认并发 1），覆盖 `merge.run` / `transcribe` / `video.export` / `clip.export`（原限 2 收紧为 1）/ `clip.focus`；轻量 IO 任务不受影响。
- **Q3 = B**：转录侧在代码层做 CPU 线程上限 + 原生线程环境变量 + 低优先级；修复 `.asr_device.json` 负缓存永不失效；venv 追加 `nvidia-cublas-cu12` / `nvidia-cudnn-cu12`，**不随 PyInstaller 打包**。
- **Q4 = A**：设置→下载与转录 增加 `transcribe.device` 单键 CUDA/CPU 切换（自动检测：有 N 且 CUDA 就绪→CUDA；无 N→CPU；有 N 但缺库→一键安装）。「首次启动向导」改名「运行环境检测」，每次启动显示，「以后不再显示」持久化；主按钮只关闭会话；检测项 6 项（新增 CUDA 运行时库）。

## 护栏常量口径

- CPU 线程：`min(4, max(2, cpu_count // 3))`，可用 `WB_CPU_THREADS` 覆盖，clamp 到 1..cpu_count。
- 硬件编码开关：`WB_HWENC_DISABLED=1/true/on` 关闭硬件编码。
- 重型并发：`WB_HEAVY_CONCURRENCY`（默认 1）。
- 低优先级：Windows `BELOW_NORMAL_PRIORITY_CLASS | CREATE_NO_WINDOW`。
- 原生线程环境：`OMP_NUM_THREADS` / `MKL_NUM_THREADS` / `OPENBLAS_NUM_THREADS` / `NUMEXPR_NUM_THREADS` / `VECLIB_MAXIMUM_THREADS`。

## 冻结 RPC 载荷（§4.3.2）

- `transcribe.hardware` → `{"has_nvidia","cuda_ready","configured","effective":"cuda"|"cpu","gpu_name","cpu_threads","reason"}`
- `transcribe.cuda.install` → `{"job":<job_dict>}`
- onboard 第 6 项 `cuda` → `{"id","title","status":"ok"|"todo","detail","hint","action","secondary_action"}`

## 不在本阶段范围（红线）

- 不加 CUDA/CPU 开关之外的任何性能设置控件。
- 不改 `bili_scribe/`，不改 6 个 `resources/prompts/*.txt` 与 `core/summary/roles.py`、`core/summary/summarizer.py`、`infra/notecache.py`。
- 不把 cublas/cudnn DLL 打进 dist/zip。
- 不做批量 `ruff --fix`。

## 待定

- 无（Q1–Q4 已全部拍板；实现细节按任务书执行）。

## 落地记录（W3-E 实测读数）

> 读数产物全部落在 `%TEMP%`，不落仓库根（避免被 `sync_mirror` 当成漂移）。下面每个数字都附产生它的命令原文。

### 一、门禁

| 项 | 命令原文 | 读数 |
|---|---|---|
| 聚焦套件 | `$env:PYTHONIOENCODING='utf-8'; .venv/Scripts/python.exe -m pytest tests/wb/test_resources.py tests/wb/test_transcriber.py tests/wb/test_asr_worker_cuda_path.py tests/wb/test_cuda_installer.py tests/wb/test_job_pool.py tests/wb/test_media_guardrails.py tests/wb/test_asr_guardrails.py tests/wb/test_service_resource_integration.py tests/wb/test_settings_transcribe_device_ui.py tests/wb/test_onboard.py -q` | `101 passed in 5.21s`，EXIT=0 |
| 前端契约 | `node tests/wb/frontend_test.js` | `全部通过（118 项）`，exit=0 |
| ruff check | `ruff check --select I001 <8 个改动文件>` | `All checks passed!`，I001_EXIT=0 |
| ruff format | 逐文件 `ruff format --check` | 8 个文件 EXIT=0 |
| 编译 | `python -m py_compile` 逐文件 | EXIT=0 |

### 二、真 GUI 验收（截图 + 配置不变）

- 截图 12 张：`docs/screenshots/resource-guardrails-0.3.4/`（onboard / settings × cpu / cuda / install 三态 × 桌面 1440 与窄态 1100），控制台错误全部为 `[]`，EXIT=0。
- 三个真实配置 sha256 与基线逐字一致（实测前后各记一次）：

```
619e28cfef528d0091cf1042932bcf201e30e08162cd35de46a22a76b37bc441  4372  ~/.bili-scribe/config.yaml
0afac4091c905abccbb7b21a161a6d985f2dcc21e176cb8bdebeb8af6428fcb8  4298  ~/.bili-scribe/workbench.json
83a76d0fa01804d991caae157b0a50091aa7ed7659cb113905d14d2161bb8b0e  4802  ~/.video-workbench/config.yaml
e4995817dc0a0763b0f96db3c98e4c79e801d86886583717e3be5c09b7ca7661  6111  ~/.video-workbench/workbench.json
```

命令：`Get-FileHash -Algorithm SHA256 <路径>`（四个文件逐个）。

### 三、实测 0.5 — 一键安装 CUDA（真网络，零 Python 零 pip）

产物 `%TEMP%wb-e2e05-install.json`，落点 `%TEMP%wb-cuda-test`（不碰用户 `models_root`）。

| 项 | 读数 |
|---|---|
| `ok` / `supported` / `canceled` | `true` / `true` / `false` |
| 镜像 | 清华（两个 wheel 都命中清华） |
| 下载字节 | 1089888126（≈1.01 GiB） |
| 落盘 DLL | 11 个 / 1581126960 B |
| 耗时 | 112.822 s |
| 临时目录残留 | `[]`（`.cuda-dl-` 与 `.tmp-` 都已清） |
| 10 项 checks | 全 `true` |

独立复核：对落盘的 `cublas64_12.dll` / `cudnn64_9.dll` / `cudnn_ops64_9.dll` 逐个 `ctypes.WinDLL` → 3 个全部加载成功，`failed: []`。复核后 `Remove-Item -Recurse -Force %TEMP%\wb-cuda-test`，`SANDBOX_LEFT=False`。

### 四、实测 1 — `export_clip` 精确切片 + `burn_subtitle`（硬件 vs 软件编码）

产物 `%TEMP%wb-e2e1-hw.json` 与 `%TEMP%wb-e2e1-cpu.json`，同一份 720×1280 / 60.181 s 输入，各 3 次重复。

| 步骤 | 编码器 | 耗时 | 产物字节 | 平均核 | 峰值核 | 峰值线程 |
|---|---|---|---|---|---|---|
| `export_clip:precise` | `h264_nvenc` | 3.091 s | 2346832 | 1.574 | 3.354 | 56 |
| `burn_subtitle` | `h264_nvenc` | 2.231 s | 2321439 | 1.557 | 3.469 | 38 |
| `export_clip:precise` | `libx264`（`WB_DISABLE_HWENC=1`） | 6.178 s | 2854273 | 3.150 | 5.603 | 30 |
| `burn_subtitle` | `libx264` | 2.636 s | 1980113 | 3.430 | 5.693 | 24 |

两条产物都过 `ffprobe`：时长 19994 / 19976 / 20014 / 20033 ms（目标 20 s），`h264`+`aac`，`720×1280`。

判据：CPU 回退路径 `avg_cores` = 3.150 / 3.430，均 **≤ 4.5**；峰值 5.603 / 5.693 是瞬时（`p95` 4.570 / 5.600），不是稳态。

### 五、实测 2 — 转录设备自动选择与 CPU 回退

产物 `%TEMP%wb-e2e2-transcribe.json`，直接起 `python -m video_workbench.workers.asr_worker <spec>`（走产品自己的 worker 入口，不绕适配层）。

| 变体 | device / compute | notes | 耗时 | 平均核 | 中位核 | 峰值核 | 峰值线程 | nice |
|---|---|---|---|---|---|---|---|---|
| `auto` | `cuda` / `float16` | `[]` | 6.50 s | 1.379 | 1.010 | 4.035 | 26 | 16384 |
| `cpu`（强制） | `cpu` / `int8` | `[]` | 8.18 s | 3.482 | 3.702 | 4.221 | 20 | 16384 |

- `nice 16384` = `BELOW_NORMAL_PRIORITY_CLASS` 在位。
- `auto` 走 GPU 时日志逐字：`CUDA 运行库已挂载：…\models\cuda` → `加载模型 device=cuda compute=float16`，无 `GPU 运行失败` 行。
- 强制 CPU 的 `avg_cores` 3.482 **≤ 4.5**。
- `segments: 0` / `srt_bytes: 0`：60 s 夹具音轨里没有可识别语音，是夹具属性，不是缺陷（两个变体同样为 0）。

**这条修复的根因（同族读数 `%TEMP%wb-e2e2b-dllpath.json`）**：三变体对照，同一份 spec、同一台机器、同一批 11 个 DLL。

| 变体 | 结果 |
|---|---|
| 只 `os.add_dll_directory` | `device=cpu`，日志 `GPU 运行失败（RuntimeError: Library cublas64_12.dll is not found or cannot be loaded），改用 CPU` |
| 只把 `models_root/cuda` 前置进子进程 `PATH` | `device=cuda` / `float16` / `notes=[]` |
| 两者都做 | 同「只 PATH」 |

⇒ `AddDllDirectory` 注册的目录**不在** `ctranslate2.dll` 内部按名字 `LoadLibrary("cublas64_12.dll")` 的搜索链上，只有 `PATH` 在。此前 `grep -r '"PATH"' video_workbench` **零命中**——产品码从未改过 `PATH`，DLL 目录只靠 `add_dll_directory`，所以 GPU 必然静默回退。修复落在两处：`core/transcriber.py::_default_runner`（走 job 的路径）与 `workers/asr_worker.py::_register_cuda_dirs`（走直接 worker 的路径）。

### 六、实测 3 — 重计算互斥池（`heavy` 并发=1）

产物 `%TEMP%wb-e2e3-pool.json`，`JobManager` 真线程、真 `ffmpeg` 重编码，两个任务背靠背提交。

| 用例 | `heavy` | 墙钟 | `merge.run` 区间 | `clip.export` 区间 | 重叠 | 平均核 | 峰值核 | 峰值线程 |
|---|---|---|---|---|---|---|---|---|
| `pool_heavy1` | 1 | 1.964 s | 0.001→1.132 | 1.133→1.950 | **−0.0 s** | 1.448 | 3.195 | 56 |
| `control_heavy4` | 4 | 1.012 s | 0.000→0.962 | 0.001→0.999 | **0.961 s** | 2.807 | 4.907 | 112 |

两个用例四个任务全部 `succeeded`、`errors` 全 `null`，产物字节一致（2040527 / 2361348）。

判据：并发=1 时重叠 −0.0 s（严格串行）；把池放到 4 时**真的**重叠了 0.961 s、峰值核 4.907、峰值线程 112。⇒ 串行是池造成的，不是任务太快或调度巧合。`merge_copy` 是 `-c copy` 太快（毫秒级）撑不起并发观测，所以两个用例都驱动真实 `export_clip` 重编码。

### 七、收尾

- 本次任务自建的 `%TEMP%` 产物已清：`wb-e2e-media`、`wb-e2e-out`、`wb-e2e2`、`wb-e2e2b`、`wb-e2e3`、`wb-fmtbase`、`wb-cuda-wheels` 七个目录 + 7 个脚本/日志，释放 1061.4 MB。
- 保留 6 份证据 JSON：`wb-e2e1-hw.json`(1673 B)、`wb-e2e1-cpu.json`(1672 B)、`wb-e2e2-transcribe.json`(2652 B)、`wb-e2e2b-dllpath.json`(1795 B)、`wb-e2e3-pool.json`(2056 B)、`wb-e2e05-install.json`(1895 B)。
- `%TEMP%` 下另有约 280 项 `wb*` 是此前会话留下的，不属于本任务，未动。

### 八、发版后发现并修掉的一处 `I001`（补记，2026-11-20）

发版提交 `4fca66f` 里 `video_workbench/core/merger.py` 的 13 条 `X as X` 重导出块是**未排序**的，
父提交 `1fabc49` 上同一文件是干净的（`ruff check --select I001` 该文件 `RC=0`），所以这是本次引入的回归。

**修法**：不用手改、不加 `# noqa`、不动 `exclude`（AGENTS.md 第三点五节明令禁止用改 `exclude`/加 `noqa` 让规则过），
直接跑 ruff 自己的规范自动修复：

```
ruff check --select I001 --fix video_workbench/core/merger.py
# Found 1 error (1 fixed, 0 remaining).  FIX_RC=0
```

它把 13 条别名拆成 13 个单名 `from ..infra.resources import (NAME as NAME,)` 语句。**此前我认为 `I001` 与 `F401`
是跷跷板**（排序块必报 8 条 `F401`：`AMF_QP`/`DECODE_THREADS_HARDWARE`/`ENCODER_ORDER`/`HARDWARE_ENCODERS`/
`NVENC_CQ`/`PRECISE_PRESET`/`QSV_QUALITY`/`cpu_threads`），**这个判断是错的**：`combine_as_imports=false` +
`force_single_line=false` 让每个别名各自成句，既满足排序又保住重导出语义，两面同时干净。

**现读读数**：

| 命令 | 读数 |
|---|---|
| `ruff check --select I001,F401 video_workbench/core/merger.py` | `All checks passed!` `RC=0` |
| `py_compile.compile('video_workbench/core/merger.py', doraise=True)` | `COMPILE_OK` |
| 真 import 后取 13 个重导出名 | `MISSING []`；`merger.os.cpu_count()` 可用；`sanitize_name('a/b:c')=='abc'`；`PRECISE_CRF==18` |
| 受影响面聚焦回归（9 个文件） | `114 passed in 8.23s` `RC=0` |
| `node tests/wb/frontend_test.js` | `全部通过（118 项）` `FE_EXIT=0` |
| 全量 `pytest tests/wb -q`（含既有 deselect） | `24 failed, 2035 passed, 1 skipped, 32 deselected, 36 errors in 127.41s`，与发版前基线逐字相同 |

**为什么全仓 `I001` 绝对数不能当门禁**（这条要留住，否则下一个人会拿它去定罪）：
`ruff check --select I001 .` 在本次修复前是 `6 errors`，修复后是 **40 errors**——多出来的 34 条全部落在
`third_party\bili-scribe\` 下（36 条里有 34 条在这个前缀里，逐文件归组现读）。成因是主仓库根的 `bili_scribe`
是 **junction**（`LinkType=Junction` → `third_party\bili-scribe\bili_scribe`），ruff 的 first-party 判定因此与
`decisions-merge-stability.md` §6.4 记的临时工作树不同。⇒ **`I001` 继续按 §6.4 排除在对比之外；本次门禁是
「改动触及的那一个文件干净」，不是全仓绝对数。**
