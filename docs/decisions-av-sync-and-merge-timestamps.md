# 音画同步与合并时间轴同源决策记录

> 决策记录。起底对象：`mg_45789bd60165`（`[未明子]2026年12月26日01时录播.mp4` 整片带章导出结尾音画错位 6.4s）。
> 修订范围：补充并收紧 [decisions-merge-stability.md](decisions-merge-stability.md) §6.2 的 `concat.txt` `duration` 写入边界，并统一全链路音频 PTS 重同步口径。

## 一、已确认的五环根因链

1. **源头（合并清单误写粗糙 `duration`）**：部分录播工具写入 FLV 头的 `onMetaData.duration` 为整秒截断值（实测 10 段全为整千毫秒，比实际包短 `0.255s ~ 1.002s`）。`service._merge_job` 的 `quick` 路径与 `ffmpeg.merge_precise` 此前都将**源文件的 `format.duration`** 写入 `concat.txt` 的 `duration` 指令，迫使 FFmpeg `concat` demuxer 提前推进下一段基准时间戳 → 9 处接缝 DTS 倒流 → MP4 muxer 将重叠包压死成 1-tick PTS 坍缩簇（累计压扁 `6.491s`）。
2. **中游解码漂移**：`extract_audio`、`_normalize_with_ffmpeg`、`read_peaks`、`extract_audio_snippet` 无音频 PTS 重同步，把 302 个重叠 AAC 包顺次展开为 PCM，导致 `audio.wav`（`9816.896s`）比视频（`9810.443s`）多出 `+6.453s`（片尾实测漂移 `+6.510s`）。
3. **语义时间轴传染**：`transcript.srt`、AI 章节切点、HUD 章节卡弹出时刻与 NLE 时间线全部继承 `+6.5s` 偏移。
4. **导出两轨分裂**：`exporter.build_args` 重编码时视频按 CFR 丢掉坍缩帧，音频未重同步留下全部重叠帧，结尾音画滞后 `6.4s`；`burn_subtitle` 重编码视频却 `-c:a copy`，同样破坏两轨对称。
5. **旧补丁参数副作用**：大 `async=1000` 依赖默认 `min_hard_comp=0.1s`，硬裁后残留 ~66ms 并以 ~2.08% 变速拉伸 ~3.4s，实测波形互相关跌至 `0.455`（带 `loudnorm` 跌至 `0.189`）。

## 二、已拍板方案

### 2.1 合并清单双口径（修订 `decisions-merge-stability.md` §6.2）

- **快速合并（`quick`）**：`service._merge_job` **一律不写 `duration` 行**（`merger.concat_list_text(paths)`），交由 `concat` demuxer 按各文件真实包时间戳推进，彻底杜绝粗糙 FLV 头压塌接缝。
- **精确合并（`precise`）**：`ffmpeg.merge_precise` 在所有中间件 `.ts` 生成后，逐个现测 `self.probe(ts_path).duration_ms`（MPEG-TS `format.duration`，覆盖音视频较长流）写入 `segments.txt`；若任一段 `.ts` 探测不到有效时长（`<= 0` 或失败），整份清单退回省略 `duration` 行，绝不拿源文件头或 `0` 冒充。
  - 实测（4 段 5.6s FLV，源头模拟截断为 5.0s）：源头 `5000ms` 产生 `bad_low=93`；只取视频流 `5600ms` 产生 `bad_low=9`；现测 `.ts` `format.duration=5653ms` 产出 `r_frame_rate=30/1`、`bad_low=0`、`bad_high=[]`。

### 2.2 全链路统一音频重同步滤镜

- 单一权威层：`video_workbench.core.audio_mix.resync_filter(sample_rate)` → `aresample={sr}:async=1:min_hard_comp=0.02:first_pts=0`（`sr` 下限 `1000Hz` 以兼容 2kHz 长片波形）。
  - 实测跨 `0.597s` 坍缩簇：`+0.9s` / `+3.4s` 均收敛到 `+3ms`，波形相关性 `ncc = 0.996–0.998`（零拉伸变调）。
- 覆盖范围（保证视频、音频、ASR 字幕、章节、波形、独立烧录共享同一 PTS 时间轴）：
  1. 切片/带章导出：`exporter.build_args`（单段及多段 Step A；`fast` `-c copy` 与无音轨除外）；
  2. 精确合并：`merger.precise_plan`、`merger.segment_audio_filter`；
  3. 转录提音频与归一化：`ffmpeg.extract_audio`、`asr_worker._normalize_with_ffmpeg`；
  4. 波形与声学片段：`waveform.read_peaks`、`clip_refine.extract_audio_snippet`；
  5. 字幕页独立烧录：`ffmpeg.burn_subtitle`（音频由 `-c:a copy` 改为重编码 AAC + `resync_filter`）。
