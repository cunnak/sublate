# 精确合并防崩溃改造（v0.3.3）

> 决策记录。任务书：`task-merge-stability-v0.3.3.md`。
> 回滚点：`bbdce4d`（v0.3.2 最后一个提交）。

## 一、目标

精确合并（规格不一致时必须重编码的那条路径）在 88–92 段长片源上连续三次把机器硬重启
（Windows `Kernel-Power 41`）。目标不是"再调一下参数"，而是把这条路径的
**内存 / 线程 / 句柄 / 命令行长度从 O(N) 降成 O(1)**，并让硬件编码器真正被用上。

## 二、已确认的事实（根因）

三次硬重启，都是"精确合并"路径：

| 任务 | 段数 | 死在 |
|---|---|---|
| `job_06eca9302362` | 92 | 78/92 |
| `job_f9ffbf02e026` | 92 | 20/92 |
| `job_701c82fe0d10` | 88（53 h264 + 35 hevc） | 14/88，已跑 73.5 分钟 |

代码侧三个放大器：

1. **单条命令 N 路并行解码。** `merger.precise_command()` 把 N 个 `-i` 和一张
   N 路 `filter_complex` 拼成一条命令，ffmpeg 同时解 N 路。88 段实测：
   1,722 线程、13,552 句柄、2,343 MB 内存、命令行 27,228 字符。
   Windows `CreateProcess` 命令行上限 32,767 字符 ⇒ **约 105 段以后必然
   `WinError 206`**，这是迟早会炸的硬墙。
2. **满核 libx264 `-preset medium`。** 没有 `-threads`、没有降优先级，
   16 线程全开抢 CPU；而机器上那块 RTX 4060 的 `h264_nvenc` 一直空着。
3. **进程登记漏了。** `infra/ffmpeg.py` 的 `merge_precise()` 从未调用
   `on_proc=ctx.register_process`，所以任务管理器里取消不掉这条子进程树。

同一段 75.8 秒 720×1280 素材的实测对照：

| 方案 | 耗时 | 峰值内存 | 峰值线程 | 平均核数 |
|---|---|---|---|---|
| 旧：单命令 + `libx264 medium` 满核 | 21.0 s | 1,180 MB | 96 | 12.8 |
| 新：逐段 `h264_nvenc p4` + `-threads 2` | 3.09 s | 270 MB | 53 | 1.59 |
| 新：逐段 `libx264 fast` + `-threads 4` | 19.14 s | 262 MB | 27 | 3.50 |

（CPU 降 93%，硬件路径快 7 倍。）

## 三、已定的方案

**逐段规范化 → 无损封装。** 每个片段单独跑一次 ffmpeg，输出统一规格的
`.ts`（MPEG-TS，SPS/PPS 内联，避开 MP4 extradata 不一致导致的"拼完花屏"），
最后一条 `-f concat -c copy` 只做封装、不重编码。

这样每段只解一路，内存/线程/句柄/命令行全部与段数无关。**任何命令里都不许再出现 N 个 `-i`。**

### 3.1 编码器：先探测，再决定

顺序 `h264_nvenc` → `h264_amf` → `h264_qsv` → `libx264`。

探测必须是**真跑一次**（`lavfi color=c=black:s=256x256:r=20:d=0.2`，10 秒超时，
`CREATE_NO_WINDOW`），结果按 `(ffmpeg_bin,)` 缓存、可 monkeypatch。
**禁止用扫 `ffmpeg -encoders` 文本的方式判断可用性**——编码器出现在列表里不等于这块卡能编。

参数（全部实测过，不是抄文档）：

| 编码器 | 参数 |
|---|---|
| `h264_nvenc` | `-preset p4 -rc vbr -cq 20 -b:v 0 -profile:v high -pix_fmt yuv420p` |
| `h264_amf` | `-quality balanced -rc cqp -qp_i 20 -qp_p 20 -profile:v high -pix_fmt yuv420p` |
| `h264_qsv` | `-preset medium -global_quality 20 -profile:v high -pix_fmt yuv420p` |
| `libx264` | `-crf 18 -preset fast -profile:v high -pix_fmt yuv420p -threads <cpu_threads>` |

`cpu_threads = min(4, max(2, (os.cpu_count() or 4) // 3))`，本机 16 线程 ⇒ **4**。
`fast` 比 `medium` 省约 15% CPU，画质差异在 `crf 18` 下不可测。

### 3.2 运行期回退

同一成片里所有 `.ts` 必须是同一个编码器、同一套参数（`avcC` 的 SPS/PPS 混了就花屏）。

- 第 1 段就失败 ⇒ `ctx.log("硬件编码失败，自动切限线程 CPU 重编码：…")`，切 `libx264`，**从第 1 段重来**，只回退一次。
- 跑到中途失败 ⇒ 非取消的情况下清掉已生成的 `.ts`，记日志，从头用 `libx264` 重来。
- `libx264` 也失败 ⇒ `WBError("PROCESS_FAILED", …)`。

### 3.3 退役 `precise_command`

旧的单命令拼装函数**整段删除**，不留死代码。它原有的单元测试
（`test_command_order_and_progress_flag`）改写成针对
`segment_normalize_command` / `concat_ts_command` 的断言——测的是"命令长什么样"，
换成新函数后这个契约仍然成立。

保留 `precise_plan()`：它的输出形状（画布、帧率、采样率、补静音清单）是
`service._merge_job` 与测试里的 `FakeFFmpeg` 共同依赖的接口，改它等于白改。

### 3.4 磁盘守卫按两块盘算

中间 `.ts` 落在 `cache_root`，成片落在输出目录，两者可能不是同一块盘。

- 不同盘 ⇒ 各自按 `estimated * 1.5 + 2 GiB` 检查。
- 同盘 ⇒ 按 `estimated * 2.5 + 2 GiB`（`.ts` 与 `.mp4` 会短暂共存）。

## 四、待定（要靠实测收敛）

- `h264_nvenc` 的 `cq`：默认 20，若成片体积明显大于 `libx264 crf=18`，抬到 21–22 并把对照数据补进本文件。
- `libx264` `fast` vs `medium`：默认 `fast`；若画质抽查发现可测差异再改回并记录。

## 五、验证口径

- 全量离线回归 `pytest tests/wb -q` + 两条 ruff。
- 真实素材 10–15 段（含 `h264`、`hevc`、`9.583 fps`）端到端：峰值线程 < 150、
  峰值句柄 < 1,500、峰值内存 < 800 MB；`ffprobe` 确认 720×1280 / 20 fps / h264 /
  yuv420p / aac 48000Hz 2ch；音视频时长差 < 0.5 s；强制 `libx264` 时平均核数 ≤ 4.5。

## 六、落地后补记（实测收敛出来的）

### 6.1 逐段规范化命令要带 `-avoid_negative_ts make_zero`

分段源里存在 `start_time` 不为 0 的段（夹具 12 段里 seg10 是 `0.185667`）。规范化时若不把
起始时间归零，TS 里会带负时间戳，拼接后音画起点一起漂。所以每段的公共参数里加
`-avoid_negative_ts make_zero` 与 `-fflags +genpts`，让每段都从 0 起算。

### 6.2 concat 清单必须声明每段真实时长（这条是实测才发现的）

**症状**：12 段 20 fps 素材拼出来，`ffprobe` 的 `r_frame_rate` 是 `240/1`。
**它不影响播放**（`avg_frame_rate`、`nb_frames`、容器 `duration` 都是对的），但那是错的元数据，
会误导下游（剪辑软件、某些播放器的帧率显示、按 fps 反推时长的脚本）。

排查过程是四个否定加两个肯定，全部在真实素材上跑：

| 尝试 | 结果 |
|---|---|
| 源段本身带 `-r 20` | `r_frame_rate` 仍 `20/1`（.ts 正确）→ 拼接后仍 `240/1` |
| concat 命令加 `-r 20` | 仍 `240/1` |
| concat 命令加 `-video_track_timescale 90000` | 仍 `240/1` |
| 每段强制 `-shortest` | 每段 `.ts` 都是 `20/1`，成片仍 `240/1` |
| 每段按帧数精确裁 `-t`（`frames/20`） | 仍 `240/1` |
| **清单里每段后写 `duration <秒>`** | **`20/1`，正确** |

**结论**：唯一有效的杠杆是 concat demuxer 的 `duration` 指令。所以
`merger.concat_list_text(paths, durations_ms=...)` 增加了可选的时长参数，每段 `file` 行后面
跟一行 `duration <秒>`（6 位小数）。

**声明值必须是真的**。容差实测（同一组 4 段 `.ts`，把声明值统一加减）：

| 声明偏差 | `r_frame_rate` | `avg_frame_rate` | 容器 `duration` |
|---|---|---|---|
| 精确 | `20/1` | `20/1` | 12.050000 |
| −0.1 s | `20/1` | `964/47` | 11.750000 |
| +0.1 s | `20/1` | `4820/247` | 12.350000 |
| −0.5 s | `20/1` | `4820/211` | 10.550000 |
| +0.5 s | `20/1` | `4820/271` | 13.550000 |

⇒ `r_frame_rate` 对偏差不敏感，但 `avg_frame_rate` 与容器 `duration` 会跟着声明值一起漂，
而 `nb_frames` 恒定 241。**所以宁可没有这一行，也不能猜一个值**：不传 `durations_ms` 时
输出与老版逐字节一致（快速拼接那条路不重编码，不需要这段修补），传了就必须条数对齐，
对不上直接抛 `WBError("VALIDATION", ...)`。

两个调用点各自决定要不要写：`infra/ffmpeg.py::merge_precise` 逐段探测过时长，直接写；
`app/service.py::_merge_job` 的快速路径只有在「每段时长都已知且非 0」时才写。

### 6.3 Step-3 实测数据（真实素材 12 段）

素材：`%TEMP%\wb-merge-accept\src\seg01..12.mp4`，`h264` + `hevc` 混排，含一段 `9.583 fps`、
两段无音轨，总时长 36.047 s。测量脚本 `%TEMP%\wb-merge-accept\step3_measure.py`
（psutil 10 ms 递归采样线程/句柄/RSS），读数落 `step3_report.json`。

| 用例 | 耗时 | 峰值线程 | 峰值句柄 | 峰值内存 | 平均核数 | `r_frame_rate` |
|---|---|---|---|---|---|---|
| 新实现 12 段（`h264_nvenc`） | 6.526 s | **71** | **803** | **280.9 MB** | 1.13 | `20/1` |
| 老实现 12 段（单命令 N 路并发解码） | 2.256 s | 449 | 3,078 | 755.2 MB | 8.26 | `20/1` |
| 新实现 3 段（强制 `libx264`） | 1.856 s | 33 | 416 | 236.8 MB | **2.16** | `20/1` |

成片规格（三例一致）：`h264` / `720x1280` / `yuv420p` / `aac` 48000 Hz 2 ch。
音视频时长差：新实现 12 段 `|36.047 − 36.076| = 0.029 s`；`libx264` 3 段 `|9.050 − 9.029| = 0.021 s`。

对照阈值全部通过：线程 71 < 150、句柄 803 < 1,500、内存 280.9 < 800 MB、
`libx264` 平均核数 2.16 ≤ 4.5、时长差 < 0.5 s。

**关于老实现更快**：`2.256 s` 确实比 `6.526 s` 快 2.9 倍，但代价是线程 6.3 倍、句柄 3.8 倍、
内存 2.7 倍，而这条路正是三次硬重启（`Kernel-Power 41`）的成因。段数继续涨，老实现是
`O(N)` 并发解码加 27 KB 级命令行（Windows `CreateProcess` 上限 32,767 字符，约 105 段撞
`WinError 206`），新实现是 `O(1)`。用 2.9 倍时间换回稳定性，这个交易是明确的，不是回归。

### 6.4 ruff 现状（默认规则集；`ruff.toml` / `pyproject.toml` / `%APPDATA%\ruff` 三处都不存在）

- 规则集已核实：仓库根、各级上级目录、`%APPDATA%\ruff` 都没有配置文件，`ruff check --show-settings`
  也不打印 `config_file`。`bbdce4d` 工作树和当前树跑的都是 ruff 0.17.3 内置默认规则，读数可比。
- `ruff check video_workbench tests/wb scripts`：`bbdce4d` 是 `Found 730 errors.`（`348 fixable`，
  208 unsafe），改完是 `Found 730 errors.`（`338 fixable`，209 unsafe）。**错误总数没变**，
  变的只是可自动修复的条数。分目录看：`video_workbench` 228 → 233、`tests/wb` 316 → 311、
  `scripts` 186 → 186。
- 本次改动的 5 个已跟踪文件：`bbdce4d` 上 `Found 34 errors.`（`19 fixable`），改完 `Found 45 errors.`
  （`20 fixable`）。逐文件：`merger.py` 5 → 6（`+2 RUF046`）、`ffmpeg.py` 5 → 15（`+5` 组
  `S110`+`BLE001` 配对、`+2 RUF100`）、`service.py` 18 → 18、`__init__.py` 1 → 1、
  `tests/wb/test_merge_precise.py` 5 → 5。规则级净增：`RUF100 +1`、`RUF046 +1`、`S110 +4`、
  `BLE001 +5`，其余 8 条规则条数不变，**没有引入新规则类别**。
- 新增的 `tests/wb/test_merge_segment_commands.py` 自带 4 条（`1 UP009` + `3 RUF100`），所以 6 个
  文件合计 `Found 49 errors.`（`24 fixable`）= 45 + 4。这 4 条不是孤例：`tests/wb` 单跑
  `--select UP009,RUF100` 有 `133 errors` 散在 `54` 个文件里，是这个目录的既有写法。
- `I001`（导入排序）不做对比：`bbdce4d` 的临时工作树里没有 `bili_scribe` 目录（主仓库那个是
  junction），ruff 的 first-party 判定因此不同，工作树比主仓库多报 7 条 `I001`。这是环境差异，
  不计入本次改动，也不能算成改善。
- `ruff format --check`：全仓 `235 files would be reformatted, 35 files already formatted`（两边一致）。
  改动涉及的 6 个文件现在是 `4 files would be reformatted, 2 files already formatted`；`bbdce4d` 上同范围
  只有 5 个文件（新测试文件还不存在），读数是 `4 files would be reformatted, 1 file already formatted`。
  ⇒ 待格式化的还是那 4 个既有文件，一个没多；新增的那个文件落盘即合规。

按仓库规则，`ruff` 的存量债不做顺手自动修复（`--fix` 会碰锁定面）。上面这几组读数就是交付口径。
