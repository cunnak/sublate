"""切片导出：文件名、FFmpeg 参数、切点偏移估算（P3-05）。

三件事刻意放在这里，而不是塞进 service：

1. **文件名**：`{项目}_{候选}_{start}-{end}_{aspect}.mp4`，逐段清洗。文件名是用户
   唯一会看到并右键复制的东西，中文、空格、`?`、`/` 都得先洗掉。
2. **参数**：精确重编码与 `-c copy` 是两条不同的命令，写成一个纯函数才测得住。
3. **切点偏移**：`-c copy` 只能切在关键帧上，实际起点会**早于**请求的起点。偏移量
   靠"导出文件实际时长 vs 期望时长"反推，不用猜、也不用扫全片关键帧。

规格来源：方案书 §5.7.3。
"""

from __future__ import annotations

import threading
import uuid
from pathlib import Path
from typing import Any, Callable, Sequence

from ..infra.files import disk_usage, sanitize_name
from ..infra.resources import SOFTWARE_ENCODER, encoder_video_args

#: 导出模式：精确重编码（默认）/ 关键帧快速切
EXPORT_MODES = ("precise", "fast")
#: 字幕处理：不烧 / 硬烧 / 软字幕
SUBTITLE_MODES = ("none", "hard", "soft")
#: 画幅：内部只用这一个写法（文件名、数据库、滤镜分支都按它比）
ASPECTS = ("16x9", "9x16")
#: 但用户嘴里的画幅不是这个写法：方案书、界面文案、B站/抖音的说法全是 ``9:16``。
#: 命令行手打 ``--aspect 9:16`` 被判「画幅只能是 16x9 / 9x16」是我们的写法问题，
#: 不是用户的错，所以在入口处收一次，往下只走规范值。
ASPECT_ALIASES = {
    "16x9": "16x9",
    "16:9": "16x9",
    "16／9": "16x9",
    "horizontal": "16x9",
    "landscape": "16x9",
    "横屏": "16x9",
    "9x16": "9x16",
    "9:16": "9x16",
    "9／16": "9x16",
    "vertical": "9x16",
    "portrait": "9x16",
    "竖屏": "9x16",
}


def normalize_aspect(aspect: str) -> str:
    """把用户写法收成 ``ASPECTS`` 里的规范值；认不出来抛 ValueError（由服务层转 VALIDATION）。"""
    key = str(aspect or "").strip().lower().replace("：", ":").replace("／", "/")
    if not key:
        raise ValueError("画幅不能是空的")
    hit = ASPECT_ALIASES.get(key) or ASPECT_ALIASES.get(key.replace("/", ":"))
    if hit is None:
        raise ValueError(f"未知画幅：{aspect}（写 16x9 / 9x16，或 16:9 / 9:16 都行）")
    return hit


CRF = 18
PRESET = "medium"
AUDIO_KBPS = 192
SAMPLE_RATE = 48000
#: 文件名里各段最多留多少字（Windows 全路径 260 的老账，宁短不长）
NAME_LIMIT = 48
#: 完整输出路径（含目录与 `.mp4`）的安全上限：Windows 默认 `MAX_PATH = 260`，
#: 预留 20 字符给 `unique_path` 的 `" (99)"` 与临时文件后缀，避免真撞 260 字符限制。
WIN_SAFE_PATH_LIMIT = 240
#: 极端超深目录时的最低主干预算，保证至少留出可辨识的主干。
MIN_NAME_BUDGET = 12
#: 自定义文件名的主干上限（未传 `out_dir` 时的默认上限）。
CUSTOM_NAME_MAX_LEN = 120


def clean_title(text: object, fallback: str = "未命名") -> str:
    """把标题洗成可进文件名的一小段。"""
    raw = str(text or "").strip()
    if not raw:
        return fallback
    # 先按 NAME_LIMIT 截，再走 sanitize_name：反过来的话截断点可能落在被清洗的字符上
    return sanitize_name(raw[: NAME_LIMIT * 2], max_len=NAME_LIMIT) or fallback


def custom_clip_filename(raw_name: object, *, max_len: int = CUSTOM_NAME_MAX_LEN) -> str:
    """清洗用户自定义导出文件名，返回带 ``.mp4`` 的安全单级文件名。

    用户手填 ``我的成片`` 或 ``我的成片.mp4`` 都合法，统一补单份 ``.mp4``；
    全是非法字符（如 ``///`` 或 ``***``）时抛 ``ValueError``，避免静默产出 ``untitled.mp4``。
    """
    text = str(raw_name or "").strip()
    if not text:
        raise ValueError("文件名不能为空")
    if text.lower().endswith(".mp4"):
        text = text[:-4].strip()
    # 先校验是否至少保留了一个合法字符（sanitize_name 空串会回退 "untitled"，这里不能静默吞错）
    probe = "".join(ch for ch in text if ch not in '<>:"/\\|?*' and ord(ch) >= 32).strip(" .")
    if not probe:
        raise ValueError('文件名不能只包含非法字符（<>:"/\\|?*）或空白')
    limit = max(MIN_NAME_BUDGET, int(max_len or CUSTOM_NAME_MAX_LEN))
    stem = sanitize_name(text, max_len=limit)
    return stem + ".mp4"


def _stamp(ms: int) -> str:
    """毫秒 → 文件名友好的时间码 `00m12.400`（冒号在 Windows 文件名里不合法）。"""
    total = max(0, int(ms))
    minutes, rest = divmod(total, 60_000)
    seconds, millis = divmod(rest, 1000)
    return f"{minutes:02d}m{seconds:02d}.{millis:03d}"


def mode_suffix(mode: str, subtitle_mode: str = "none") -> str:
    """模式后缀。

    别看这只是一段小尾巴：三种模式（精确/快速/硬烧）切同一段时输出**必须**不同名，
    否则后一次把前一次覆盖掉，队列里三行都写「完成」而磁盘上只剩一个文件——用户会
    以为导出了三条片。
    """
    if mode not in EXPORT_MODES:
        raise ValueError(f"未知导出模式：{mode}")
    if subtitle_mode not in SUBTITLE_MODES:
        raise ValueError(f"未知字幕处理：{subtitle_mode}")
    if subtitle_mode == "none":
        return mode
    return f"{mode}-{subtitle_mode}"


def clip_filename(
    *,
    project_title: object,
    candidate_title: object,
    start_ms: int,
    end_ms: int,
    aspect: str = "16x9",
    suffix: str = "",
    output_name: object = "",
    out_dir: str | Path | None = None,
) -> str:
    """生成导出文件名：支持自定义名、同名去重、按 ``out_dir`` 倒扣 Windows 260 路径预算。

    1. 传入非空 ``output_name``：按用户自定义名清洗并补 ``.mp4``（同样受 ``out_dir`` 预算保护）；
    2. 留空自动命名：``{项目}[_{候选}]_{start}-{end}_{aspect}[_{模式}].mp4``；
       项目名与候选名一致时自动去重，不再拼成 ``标题_标题_...``；
    3. 传入 ``out_dir`` 时，自动按 :data:`WIN_SAFE_PATH_LIMIT` 倒扣目录与固定尾巴长度，
       优先裁剪标题段以保全时间码、画幅/模式后缀与 ``.mp4``。
    """
    dir_len = (len(str(out_dir)) + 1) if out_dir is not None and str(out_dir) else 0
    custom_raw = str(output_name or "").strip()
    if custom_raw:
        max_stem = (
            max(MIN_NAME_BUDGET, WIN_SAFE_PATH_LIMIT - dir_len - len(".mp4"))
            if dir_len
            else CUSTOM_NAME_MAX_LEN
        )
        return custom_clip_filename(custom_raw, max_len=max_stem)

    proj = clean_title(project_title, "项目")
    cand = clean_title(candidate_title, "切片")
    same_title = cand == proj

    tail_parts = [
        f"{_stamp(start_ms)}-{_stamp(end_ms)}",
        aspect if aspect in ASPECTS else "16x9",
    ]
    if suffix:
        tail_parts.append(clean_title(suffix, "out"))

    head_parts = [proj] if same_title else [proj, cand]
    if dir_len:
        # 固定尾部（含与标题段之间的 `_`、各尾段间 `_` 与 `.mp4`）
        tail_len = len("_".join(tail_parts)) + 1 + len(".mp4")
        title_budget = max(MIN_NAME_BUDGET, WIN_SAFE_PATH_LIMIT - dir_len - tail_len)
        joined_head = "_".join(head_parts)
        if len(joined_head) > title_budget:
            if len(head_parts) == 1:
                head_parts = [sanitize_name(proj, max_len=title_budget) or "项目"]
            elif title_budget < 16:
                # 极窄预算下只保留更有区分度的候选标题
                head_parts = [sanitize_name(cand, max_len=title_budget) or "切片"]
            else:
                # 双段优先给候选标题留 2/3 预算，项目名留 1/3
                cand_budget = max(8, (title_budget - 1) * 2 // 3)
                proj_budget = max(4, title_budget - 1 - cand_budget)
                head_parts = [
                    sanitize_name(proj, max_len=proj_budget) or "项目",
                    sanitize_name(cand, max_len=cand_budget) or "切片",
                ]
    return "_".join([*head_parts, *tail_parts]) + ".mp4"


def _hud_chains(lines: Sequence[str], base_label: str) -> list[str]:
    """把 HUD 图里的**第一条** overlay 链接到真实的基础视频标签上。

    `hud_overlay.build_overlay_filter_chains` 收到的 `base_video_label` 是空串——
    因为拼命令时还不知道画幅那一侧会产出 `[vpre]` 还是 `[vout]`（模糊背景那条
    图自带输出标签）。所以先让它按空串生成，再把第一条 overlay 链的左侧补上
    真实标签。

    **只改第一条**：后续每条 overlay 的左侧是上一条产出的 `[vhudN]`，那是图内部
    的标签，动它就是错的。判据是「含 `overlay=` 且以 `[ov` 开头」——比数下标更
    抗得住将来 HUD 链结构变化。
    """
    out: list[str] = []
    patched = False
    for line in lines:
        if not patched and base_label and "overlay=" in line and line.startswith("[ov"):
            out.append(base_label + line)
            patched = True
            continue
        out.append(line)
    return out


def _hud_chain(line: str, base_label: str) -> str:
    """把 HUD 图里的第一条 overlay 链接到真实的基础视频标签上。

    `hud_overlay.build_overlay_filter_chains` 收到的 `base_video_label` 是空串——
    因为在拼命令时还不知道画幅那一侧会产出 `[vpre]` 还是 `[vout]`（模糊背景那条
    图自带输出标签）。所以调用方先让它按空串生成，再把第一条 overlay 链的左侧
    补上真实标签。

    **只改第一条**：后续每条 overlay 的左侧是上一条产出的 `[vhudN]`，那是图内部
    的标签，动它就是错的。判据是「行里出现 `overlay=` 且以 `[ov` 开头」——比数
    下标更抗得住将来 HUD 链结构变化。
    """
    if base_label and "overlay=" in line and line.startswith("[ov"):
        return base_label + line
    return line


def _replace_maps(
    args: list[str], video_label: str, audio_label: str, subtitle_mode: str
) -> list[str]:
    """把已经排好的 `-map` 换成滤镜图里的标签。

    拼接顺序上 `-map` 先写（视频、音频、可选软字幕），音频滤镜图是后算的，
    所以只能回头改前两个值。数到第三个就停——第三个是软字幕轨，不能动。
    """
    out = list(args)
    seen = 0
    for index, token in enumerate(out):
        if token != "-map":
            continue
        if seen == 0:
            out[index + 1] = video_label
        elif seen == 1:
            out[index + 1] = audio_label
        seen += 1
        if seen >= 2:
            break
    return out


def build_args(
    ffmpeg_bin: str,
    *,
    src: str,
    dest: str,
    start_ms: int,
    end_ms: int,
    mode: str = "precise",
    subtitle: str = "",
    subtitle_mode: str = "none",
    crf: int = CRF,
    preset: str = PRESET,
    aspect: str = "16x9",
    vertical_mode: str = "center",
    crop_x: float = 0.5,
    focus: list[dict] | None = None,
    duration_ms: int = 0,
    src_crop: dict[str, int] | None = None,
    focus_cuts: list[int] | None = None,
    bgm: str = "",
    bgm_volume: float = 0.25,
    bgm_duck: bool = True,
    fade_ms: int = 0,
    source_audio: bool = True,
    encoder: str = SOFTWARE_ENCODER,
    decode_threads: int = 0,
    encode_threads: int = 0,
    force_software: bool = False,
    software_encoder: str = SOFTWARE_ENCODER,
    hud_events: Sequence[Any] | None = None,
    loudnorm: bool = False,
    chapters_meta: str = "",
    fps: float = 0.0,
) -> list[str]:
    """拼导出命令。

    `-ss` 放在 `-i` 之前（快速定位），精确模式下配合 `-t` 重编码，切点仍然准；
    这是 FFmpeg 官方推荐的做法，比 `-ss` 放后面快一个量级而精度在 1 帧内。

    画幅与字幕要一起决定用 `-vf` 还是 `-filter_complex`：

    - 原比例 / 竖屏居中 / 竖屏跟随 → 单链 `-vf`（硬烧字幕接在这条链末尾）
    - 竖屏模糊背景 → 两路输入（背景 + 前景）叠一次，必须 `-filter_complex`，
      硬烧字幕挂在叠好之后那一级，否则字幕也被模糊
    - `src_crop` 是素材自带的黑边（`reframe.detect_crop` 的结果），三种竖屏模式都先削掉
    - P6-03 起：混 BGM / 闪避 / 淡入淡出也走 `-filter_complex`（音频侧链必须用图），
      此时视频这一侧若本来只有 `-vf`，也要折进图里拼成 `[0:v]…[vout]`

    映射写在分支里，不要在拼完 args 之后回头删 `-map`——软字幕那条路径也有 `-map`，
    删错就是把字幕轨丢了。
    """
    if mode not in EXPORT_MODES:
        raise ValueError(f"未知导出模式：{mode}")
    if subtitle_mode not in SUBTITLE_MODES:
        raise ValueError(f"未知字幕处理：{subtitle_mode}")
    if aspect not in ASPECTS:
        aspect = normalize_aspect(aspect)
    # HUD 与响度均衡都必须重编码：`-c copy` 既画不上 overlay，也改不了响度。
    # 与其在快速模式里静默失效（用户看到「完成」但片子上没有章节卡），不如直接
    # 升到精确重编码——与多段拼接、竖屏、硬字幕的处理口径一致。
    if mode == "fast" and (hud_events or loudnorm):
        mode = "precise"
    if subtitle_mode != "none" and not subtitle:
        raise ValueError("选了字幕处理却没给字幕文件")
    # 一键软解降级（D9 §3）：force_software 为真时**不看硬编探测结论**，直接换成软编。
    # 必须在这里收口——命令是本函数拼的，改调用方等于每个调用点都要记得改一次。
    #
    # 换成哪个软编由**调用方注入**（`software_encoder`），不在这里探测、也不写死
    # `SOFTWARE_ENCODER`：纯 LGPL 构建里 libx264 根本不存在，写死等于拼出一条必失败
    # 的命令（`-c:v libx264` + 被静默忽略的 `-crf`/`-preset`）。探测要起子进程，而
    # 拼命令行不该有副作用——真实取值由 service 侧走 `detect_software_encoder` 拿到后传进来。
    # 默认值仍是 `SOFTWARE_ENCODER`，所以不传的调用点行为逐字不变。
    if force_software:
        encoder = software_encoder

    start = max(0, int(start_ms))
    span = max(1, int(end_ms) - start)

    # ---- 画面这一侧先算好，后面才知道视频要映射到哪条流
    #
    # **硬字幕不再折进 vf/graph**：HUD 必须排在字幕之前，而 vf 是一条线性串，
    # 字幕一旦拼进去就没法再往中间插 overlay。所以这里只算「画幅那一侧」，
    # 字幕留到拼图时按「HUD → 淡变 → 字幕」的顺序单独挂。没有 HUD 且没有
    # 音频图时仍走原来的 `-vf`（把字幕拼进 vf），保持既有命令逐字不变。
    graph = ""
    vf = ""
    if aspect == "9x16":
        from . import reframe

        vf, graph = reframe.vertical_filters(
            vertical_mode=vertical_mode,
            crop_x=crop_x,
            focus=focus or [],
            duration_ms=duration_ms or span,
            src_crop=src_crop,
            cuts=list(focus_cuts or ()),
        )
    from ..infra.ffmpeg import subtitle_filter

    burned = subtitle_filter(subtitle) if subtitle_mode == "hard" else ""
    # 「要不要拼滤镜图」在这里一次判定：HUD / 音频 / 画面淡变 / 模糊背景任一成立
    # 就必须走 -filter_complex，否则维持单链 -vf。
    from . import audio_mix

    vfade = audio_mix.fade_filters(span, fade_ms, audio=False)
    need_graph = bool(graph or hud_events or vfade)
    video_map = "[vout]" if (graph or need_graph) else "0:v:0"

    args = [
        ffmpeg_bin,
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
    ]
    if int(decode_threads or 0) > 0:
        # 解码线程必须挂在第一个 -i 之前，放后面只对下一个输入生效
        args += ["-threads", str(int(decode_threads))]
    args += [
        "-ss",
        f"{start / 1000:.3f}",
        "-i",
        src,
    ]
    # ---- 输入序号一律用递增计数器分配。
    #
    # 改造前这里是手写常量：`next_input = 2 if soft else 1`，但 BGM 的 `-i` 是
    # 无条件先追加的，于是「软字幕 + BGM」同时开时 bgm_index=2 实际指向字幕、
    # `-map 1:0` 指向 BGM——ffmpeg 会把 mp3 当成字幕轨去封装 mov_text，报错
    # 或者更糟：静默产出一条没有字幕、音轨被替换的片子。计数器分配从结构上
    # 消除这类错位，后续再加输入（章节元数据、HUD 图）也不会重犯。
    next_input = 1
    bgm_index = 0
    if bgm:
        # BGM 一般比切片长或短，`-stream_loop -1` 让它循环，长度由 `-t` 收口
        bgm_index = next_input
        args += ["-stream_loop", "-1", "-i", bgm]
        next_input += 1
    subtitle_index = 0
    if subtitle_mode == "soft":
        # `-ss` 只作用于第一个输入。字幕轨不 `-itsoffset` 回去，成片里的软字幕
        # 就按源时间走：前 start 秒一句没有，之后全错位。
        subtitle_index = next_input
        args += ["-itsoffset", f"{-start / 1000:.3f}", "-i", subtitle]
        next_input += 1
    # 章节元数据（Q6）：`-f ffmetadata` 是一个**独立输入**，序号从同一个计数器拿
    meta_index = 0
    if chapters_meta:
        meta_index = next_input
        args += ["-f", "ffmetadata", "-i", str(chapters_meta)]
        next_input += 1
    # HUD 卡片（Q8）：每张一个 `-loop 1 -t N -i card.png`
    hud_chains: list[str] = []
    hud_label = ""
    if hud_events:
        from . import hud_overlay

        hud_inputs, hud_chains, hud_label = hud_overlay.build_overlay_filter_chains(
            "", hud_events, next_input, fps=float(fps or 0) or 30.0, output_label="[vhud]"
        )
        args += hud_inputs
        next_input += sum(1 for token in hud_inputs if token == "-i")

    # `-map` 与 `-t` 必须在**所有** `-i` 之后：写在中间的话，`-t` 会被 ffmpeg 当成
    # 下一个输入的限长选项（表现为 HUD 图只存在 0 秒、或者整条命令报错）。
    args += ["-map", video_map, "-map", "0:a?"]
    if subtitle_mode == "soft":
        args += ["-map", f"{subtitle_index}:0"]
    args += ["-t", f"{span / 1000:.3f}"]

    # ---- 音频这一侧（P6-03）：闪避/混音/淡入淡出都要滤镜图
    audio_chains, audio_label = audio_mix.build_audio_graph(
        span_ms=span,
        bgm=bool(bgm),
        volume=bgm_volume,
        duck=bgm_duck,
        fade_ms=fade_ms,
        bgm_index=bgm_index,
        source_audio=source_audio,
        loudnorm=bool(loudnorm),
    )

    if audio_chains or need_graph:
        # 合成顺序铁律：画幅裁剪/竖屏追踪 → HUD overlay → 画面淡入淡出 → 硬字幕。
        #
        # HUD 在淡入淡出**之前**：淡变的是画面，卡片该跟着一起暗下去；反过来会
        # 得到「画面淡出、卡片还亮着」的穿帮。硬字幕在**最后**：字幕要压在干净
        # 画面上，先烧再叠 HUD 会被半透明卡底染色。
        chains: list[str] = []
        video_label = ""
        if graph:
            # 模糊背景那条图自带 [vout]；字幕另行挂在 HUD 之后
            chains.append(reframe.blur_graph("", src_crop=src_crop))
            video_label = "[vout]"
        elif vf:
            chains.append(f"[0:v]{vf}[vpre]")
            video_label = "[vpre]"
        if hud_events:
            if not video_label:
                chains.append("[0:v]null[vhudbase]")
                video_label = "[vhudbase]"
            chains += _hud_chains(hud_chains, video_label)
            video_label = hud_label
        if vfade:
            source = video_label or "[0:v]"
            chains.append(f"{source}{','.join(vfade)}[vfinal]")
            video_label = "[vfinal]"
        if burned:
            chains.append(f"{video_label or '[0:v]'}{burned}[vsub]")
            video_label = "[vsub]"
        if source_audio and any("[0:a]" in chain for chain in audio_chains):
            chains.append(f"[0:a]{audio_mix.resync_filter(SAMPLE_RATE)}[aresync]")
            audio_chains = [chain.replace("[0:a]", "[aresync]") for chain in audio_chains]
        chains.extend(audio_chains)
        if video_label or audio_label:
            args = _replace_maps(
                args,
                video_label or "0:v:0",
                audio_label or "0:a?",
                subtitle_mode,
            )
        if chains:
            args += ["-filter_complex", ";".join(chains)]
    elif graph:
        args += ["-filter_complex", graph]
    elif vf or burned:
        # 没有 HUD/音频图时维持旧口径：字幕拼进 vf，命令与改造前逐字一致
        args += ["-vf", f"{vf},{burned}" if vf and burned else (vf or burned)]
    if meta_index:
        args += ["-map_metadata", str(meta_index)]

    resync_args = (
        ["-af", audio_mix.resync_filter(SAMPLE_RATE)] if source_audio and not audio_label else []
    )
    if mode == "precise":
        args += [
            *encoder_video_args(encoder, crf=crf, preset=preset, threads=encode_threads),
            *resync_args,
            "-c:a",
            "aac",
            "-b:a",
            f"{AUDIO_KBPS}k",
            "-ar",
            str(SAMPLE_RATE),
        ]
        if subtitle_mode == "soft":
            args += ["-c:s", "mov_text", "-metadata:s:s:0", "language=chi"]
    else:
        # 快速模式：不重编码。软字幕仍要把字幕编成 mov_text，所以这条路径只对
        # 视频/音频是 copy；带滤镜时 copy 会失败，所以竖屏/硬字幕强制走重编码。
        if graph or vf or audio_chains or vfade:
            args += [
                *encoder_video_args(encoder, crf=crf, preset=preset, threads=encode_threads),
                *resync_args,
                "-c:a",
                "aac",
                "-b:a",
                f"{AUDIO_KBPS}k",
                "-ar",
                str(SAMPLE_RATE),
            ]
            if subtitle_mode == "soft":
                args += ["-c:s", "mov_text", "-metadata:s:s:0", "language=chi"]
        else:
            args += ["-c", "copy", "-avoid_negative_ts", "make_zero"]
            if subtitle_mode == "soft":
                args += ["-c:s", "mov_text", "-metadata:s:s:0", "language=chi"]

    args += ["-movflags", "+faststart", dest]
    return args


def build_multirange_segment_args(
    ffmpeg_bin: str,
    *,
    src: str,
    dest: str,
    start_ms: int,
    end_ms: int,
    aspect: str = "16x9",
    vertical_mode: str = "center",
    crop_x: float = 0.5,
    focus: list[dict[str, Any]] | None = None,
    src_crop: dict[str, int] | None = None,
    focus_cuts: list[int] | None = None,
    fps: float = 30.0,
    has_audio: bool = True,
    encoder: str = SOFTWARE_ENCODER,
    decode_threads: int = 0,
    encode_threads: int = 0,
    force_software: bool = False,
    software_encoder: str = SOFTWARE_ENCODER,
) -> list[str]:
    """Step A 的单子段命令：只做裁切、画幅与规格统一，不烧字幕/不混 BGM/不淡出。

    多段拼接时每一段先产出一份同尺寸、同帧率、同像素格式、同音频规格的 MP4，
    这样 Step B 的 concat 不会因为时基或采样率不同而花屏、漂移。画幅与 reframe
    仍复用既有 build_args，本函数只在末尾补规格参数。
    """
    span = max(1, int(end_ms) - int(start_ms))
    args = build_args(
        ffmpeg_bin,
        src=src,
        dest=dest,
        start_ms=start_ms,
        end_ms=end_ms,
        mode="precise",
        subtitle="",
        subtitle_mode="none",
        aspect=aspect,
        vertical_mode=vertical_mode,
        crop_x=crop_x,
        focus=focus or [],
        duration_ms=span,
        src_crop=src_crop,
        focus_cuts=list(focus_cuts or ()),
        bgm="",
        fade_ms=0,
        source_audio=bool(has_audio),
        encoder=encoder,
        decode_threads=decode_threads,
        encode_threads=encode_threads,
        force_software=force_software,
        software_encoder=software_encoder,
    )
    # build_args 已带 -pix_fmt yuv420p；这里补帧率与立体声，且必须插在 dest 前。
    extra = ["-r", f"{max(1.0, float(fps or 30.0)):.6f}"]
    if has_audio:
        extra += ["-ac", "2"]
    return args[:-1] + extra + args[-1:]


def build_multirange_concat_args(
    ffmpeg_bin: str,
    *,
    seg_paths: Sequence[str],
    seg_durations_ms: Sequence[int],
    dest: str,
    seam_crossfade_ms: int = 0,
    has_audio: bool = True,
    subtitle: str = "",
    subtitle_mode: str = "none",
    bgm: str = "",
    bgm_volume: float = 0.25,
    bgm_duck: bool = True,
    fade_ms: int = 0,
    encoder: str = SOFTWARE_ENCODER,
    crf: int = CRF,
    preset: str = PRESET,
    decode_threads: int = 0,
    encode_threads: int = 0,
    force_software: bool = False,
    software_encoder: str = SOFTWARE_ENCODER,
    hud_events: Sequence[Any] | None = None,
    loudnorm: bool = False,
    chapters_meta: str = "",
    fps: float = 0.0,
) -> list[str]:
    """Step B：拼接 N 个已规范化的子段，音画严格等长。

    关键在接缝：音频用 acrossfade 时每接缝会吃掉 d 毫秒，视频必须在每条接缝
    的左右各修剪 d/2，否则每过一段就多出 d 毫秒的渐进漂移。字幕文件由上层按
    同样的累计偏移重映射，这里只负责在成片总时间轴上烧/挂。
    """
    paths = [str(item) for item in seg_paths]
    durations = [max(1, int(item)) for item in seg_durations_ms]
    if not paths:
        raise ValueError("多段拼接至少需要 1 个子段")
    if len(paths) != len(durations):
        raise ValueError("子段路径与时长数量不一致")
    if subtitle_mode not in SUBTITLE_MODES:
        raise ValueError(f"未知字幕处理：{subtitle_mode}")
    if subtitle_mode != "none" and not subtitle:
        raise ValueError("选了字幕处理却没给字幕文件")
    if force_software:
        encoder = software_encoder

    seam = max(0, int(seam_crossfade_ms or 0))
    use_seam = bool(has_audio and seam > 0 and len(paths) > 1)
    total_ms = sum(durations) - (len(paths) - 1) * seam if use_seam else sum(durations)
    total_ms = max(1, total_ms)

    args = [ffmpeg_bin, "-hide_banner", "-loglevel", "error", "-y"]
    if int(decode_threads or 0) > 0:
        args += ["-threads", str(int(decode_threads))]
    for path in paths:
        args += ["-i", path]
    # 输入序号同样用递增计数器分配（与 build_args 同一口径）。
    next_input = len(paths)
    bgm_index = 0
    if bgm:
        bgm_index = next_input
        args += ["-stream_loop", "-1", "-i", str(bgm)]
        next_input += 1
    subtitle_index = 0
    if subtitle_mode == "soft":
        subtitle_index = next_input
        args += ["-i", str(subtitle)]
        next_input += 1
    # 章节元数据（Q6）
    meta_index = 0
    if chapters_meta:
        meta_index = next_input
        args += ["-f", "ffmetadata", "-i", str(chapters_meta)]
        next_input += 1
    # HUD 卡片（Q8）：每张一个 `-loop 1 -t N -i card.png`
    hud_chains: list[str] = []
    hud_label = ""
    if hud_events:
        from . import hud_overlay

        hud_inputs, hud_chains, hud_label = hud_overlay.build_overlay_filter_chains(
            "", hud_events, next_input, fps=float(fps or 0) or 30.0, output_label="[vhud]"
        )
        args += hud_inputs
        next_input += sum(1 for token in hud_inputs if token == "-i")

    from . import audio_mix

    chains: list[str] = []
    video_label = "[vcat]"
    audio_label = ""

    if use_seam:
        fade_s = seam / 1000.0
        for index, duration in enumerate(durations):
            start = fade_s / 2.0 if index > 0 else 0.0
            end = duration / 1000.0 - (fade_s / 2.0 if index < len(paths) - 1 else 0.0)
            if end <= start:
                start, end = 0.0, duration / 1000.0
            chains.append(
                f"[{index}:v]trim=start={start:.6f}:end={end:.6f},setpts=PTS-STARTPTS[v{index}]"
            )
        chains.append(
            "".join(f"[v{index}]" for index in range(len(paths)))
            + f"concat=n={len(paths)}:v=1:a=0[vcat]"
        )
        for index in range(len(paths)):
            chains.append(f"[{index}:a]asetpts=PTS-STARTPTS[a{index}]")
        previous = "[a0]"
        for index in range(1, len(paths)):
            out = "[acat]" if index == len(paths) - 1 else f"[acf{index}]"
            chains.append(f"{previous}[a{index}]acrossfade=d={fade_s:.3f}:c1=tri:c2=tri{out}")
            previous = out
        audio_label = "[acat]"
    elif has_audio:
        joined = "".join(f"[{index}:v][{index}:a]" for index in range(len(paths)))
        chains.append(f"{joined}concat=n={len(paths)}:v=1:a=1[vcat][acat]")
        audio_label = "[acat]"
    else:
        chains.append(
            "".join(f"[{index}:v]" for index in range(len(paths)))
            + f"concat=n={len(paths)}:v=1:a=0[vcat]"
        )

    # 画面淡变**不在这里**做：HUD 必须叠在淡变之前（卡片要跟着画面一起暗下去），
    # 而 HUD 链在下面才拼进去。放在这里会让 `[vfaded]` 被定义两次，ffmpeg 报
    # `Filter 'fade:default' has output 2 (vfaded) unconnected`。

    # 响度均衡（Q8）：先对原声做 EBU R128，再进闪避/混音——顺序反了会把被
    # 闪避压低的 BGM 一起拉起来，人声反而被顶回去。
    norm_label = ""
    if loudnorm and has_audio and audio_label:
        chains.append(f"{audio_label}{audio_mix.LOUDNORM_FILTER}[anorm]")
        norm_label = "[anorm]"
        audio_label = norm_label

    if bgm:
        volume = audio_mix.clamp_volume(bgm_volume)
        chains.append(
            f"[{bgm_index}:a]atrim=duration={total_ms / 1000.0:.3f},"
            f"asetpts=PTS-STARTPTS,volume={volume:.4f}[abgm]"
        )
        if has_audio and audio_label:
            if bgm_duck:
                chains.append(f"{audio_label}asplit=2[amain][akey]")
                chains.append(f"[abgm][akey]sidechaincompress={audio_mix.duck_filters()}[abgmduck]")
                chains.append(
                    "[amain][abgmduck]amix=inputs=2:duration=first:dropout_transition=0"
                    ":normalize=0[amixed]"
                )
            else:
                chains.append(
                    f"{audio_label}[abgm]amix=inputs=2:duration=first:dropout_transition=0"
                    ":normalize=0[amixed]"
                )
            audio_label = "[amixed]"
        else:
            audio_label = "[abgm]"

    afade = audio_mix.fade_filters(total_ms, fade_ms, audio=True)
    if afade and audio_label:
        chains.append(f"{audio_label}{','.join(afade)}[aout]")
        audio_label = "[aout]"

    # 合成顺序铁律：拼接 → HUD overlay → 画面淡入淡出 → 硬字幕
    if hud_events:
        chains += _hud_chains(hud_chains, video_label)
        video_label = hud_label

    vfade = audio_mix.fade_filters(total_ms, fade_ms, audio=False)
    if vfade:
        chains.append(f"{video_label}{','.join(vfade)}[vfaded]")
        video_label = "[vfaded]"

    if subtitle_mode == "hard":
        from ..infra.ffmpeg import subtitle_filter

        chains.append(f"{video_label}{subtitle_filter(subtitle)}[vout]")
        video_label = "[vout]"

    args += ["-map", video_label]
    if audio_label:
        args += ["-map", audio_label]
    if subtitle_mode == "soft":
        args += ["-map", f"{subtitle_index}:0"]
    if meta_index:
        args += ["-map_metadata", str(meta_index)]

    args += ["-filter_complex", ";".join(chains)]
    args += encoder_video_args(encoder, crf=crf, preset=preset, threads=encode_threads)
    if audio_label:
        args += ["-c:a", "aac", "-b:a", f"{AUDIO_KBPS}k", "-ar", str(SAMPLE_RATE), "-ac", "2"]
    if subtitle_mode == "soft":
        args += ["-c:s", "mov_text", "-metadata:s:s:0", "language=chi"]
    args += ["-movflags", "+faststart", str(dest)]
    return args


def duration_delta_ms(expected_ms: int, actual_ms: int) -> int:
    """成片时长 − 期望时长（毫秒）。

    快速模式（`-c copy`）只会切在关键帧上：起点可能前移 → 成片**更长**；
    片尾也落在关键帧上 → 也可能更长或更短。所以这里保留符号，别把"更长"当成
    没偏移——第一版就是这么错的：多带 1.4 秒还报"正好落在关键帧上"。
    """
    return int(actual_ms) - int(expected_ms)


# ---------------------------------------------------------------- 体积与空间
#
# D9 §3 的两条硬预检：入队前按源片码率 × 时长估输出体积，并要求目标盘可用空间
# ≥ 估算体积 × 1.5。这两个数都要能被界面直接显示（"还差 2.3 GB"），所以函数返回
# 数字而不是布尔。

#: 没给 `bitrate_bps` 时的导出码率假设。取 8 Mbps：1080p H.264 的常见落点，
#: 也是"宁可多留一点余量"的那一侧——估小了会让导出跑到一半才 DISK_FULL。
DEFAULT_EXPORT_BPS = 8_000_000
#: 空间硬预检倍数（D9 §3 逐字：`估算体积 × 1.5`）。
DISK_HEADROOM_FACTOR = 1.5


def estimate_output_bytes(duration_sec: float, bitrate_bps: int | None = None) -> int:
    """按时长 × 码率估输出体积（字节）。音频按 `AUDIO_KBPS` 叠在视频码率上。

    码率缺省/非法一律回落到 `DEFAULT_EXPORT_BPS`，时长负数按 0 算——
    预检拿到的永远是"至少这么大"，不会因为一个脏参数放行一次注定失败的导出。
    """
    try:
        rate = int(bitrate_bps) if bitrate_bps else 0
    except (TypeError, ValueError):
        rate = 0
    if rate <= 0:
        rate = DEFAULT_EXPORT_BPS
    rate += AUDIO_KBPS * 1000
    try:
        seconds = max(0.0, float(duration_sec or 0.0))
    except (TypeError, ValueError):
        seconds = 0.0
    return int(seconds * rate / 8.0)


def check_disk_headroom(
    output_path: str | Path,
    estimated_bytes: int,
    *,
    factor: float = DISK_HEADROOM_FACTOR,
) -> tuple[bool, int, int]:
    """空间硬预检：返回 `(够不够, 可用字节, 缺口字节)`。

    `output_path` 可以是文件也可以是目录：带后缀且不是已存在目录时按它的父目录探。

    **读不到磁盘时不拦截**（返回 `(True, 0, 0)`）。理由：读不到不等于满了，
    而把"网络盘偶发超时"判成 DISK_FULL 会让每一次导出都被一道假闸挡住；
    真写不进去时 FFmpeg 自己会报 `No space left on device`，那条路同样归因。
    """
    probe = Path(output_path)
    if probe.suffix and not probe.is_dir():
        probe = probe.parent
    usage = disk_usage(probe)
    need = int(max(0, int(estimated_bytes or 0)) * float(factor or 0.0))
    if usage is None:
        return (True, 0, 0)
    free = int(usage.get("free_bytes") or 0)
    return (free >= need, free, max(0, need - free))


# ---------------------------------------------------------------- 导出队列
#
# 字段 owner 是 `desktop/shared/ipc-contract.ts` 的 `ExportQueueItem`：11 个字段
# 加 D15 唯一 additive 的 `force_software?`。`export.queue.list` 里多一个键就是
# 契约外扩，所以 `item_view()` 是唯一出口，内部字段（params / 排序号）不外泄。

#: 六态。
QUEUE_STATUSES = ("queued", "running", "paused", "done", "failed", "canceled")
#: 终态：`control` 对它们一律幂等空操作。
QUEUE_TERMINAL = frozenset({"done", "failed", "canceled"})
#: `export.queue.control` 的六个动作（D15 §15.5 逐字）。
QUEUE_ACTIONS = ("pause", "resume", "cancel", "up", "down", "clear_done")
#: 对外字段（顺序即 `ExportQueueItem` 的声明顺序）。
ITEM_KEYS = (
    "id",
    "project_id",
    "title",
    "status",
    "progress",
    "estimated_bytes",
    "output_path",
    "encoder",
    "error_code",
    "error_message",
)
#: 允许由 `update()` 改的内部字段（其余只能由队列自己动）。
_EDITABLE = frozenset(
    {"status", "progress", "encoder", "error_code", "error_message", "estimated_bytes"}
)


def item_view(item: dict[str, Any]) -> dict[str, Any]:
    """内部条目 → `ExportQueueItem`。`force_software` 恒为布尔（可选字段给足值）。"""
    view = {key: item.get(key) for key in ITEM_KEYS}
    view["progress"] = max(0, min(100, int(item.get("progress") or 0)))
    view["estimated_bytes"] = (
        None if item.get("estimated_bytes") is None else int(item["estimated_bytes"])
    )
    view["force_software"] = bool(item.get("force_software"))
    return view


class ExportQueue:
    """导出/合并任务的独立有序队列（D9 §3）。

    **只做状态机，不自己跑 FFmpeg。** 真正的执行由 `launch` 注入：service 把它接到
    `JobManager`（`pool="heavy"`，受 `heavy_concurrency` 护栏），单测注入一个
    记账函数。这样"队列逻辑"与"编码执行"分开验，也不会在单测里意外起一个真进程。

    `on_change` 在**每一次**状态变更后调用一次，参数是完整快照——`export.queue.updated`
    是快照式事件（D15 §15.2），不做增量 diff。
    """

    def __init__(
        self,
        *,
        id_factory: Callable[[], str] | None = None,
        launch: Callable[[dict[str, Any]], Any] | None = None,
        on_change: Callable[[list[dict[str, Any]]], None] | None = None,
    ) -> None:
        self._items: list[dict[str, Any]] = []
        self._lock = threading.Lock()
        self._id_factory = id_factory or (lambda: "q_" + uuid.uuid4().hex[:12])
        self.launch = launch
        self.on_change = on_change

    # ------------------------------------------------------------ 读

    def items(self) -> list[dict[str, Any]]:
        with self._lock:
            return [item_view(item) for item in self._items]

    def raw(self, item_id: str) -> dict[str, Any] | None:
        with self._lock:
            found = self._find(item_id)
            return None if found is None else dict(found)

    def running(self) -> dict[str, Any] | None:
        with self._lock:
            found = next((i for i in self._items if i["status"] == "running"), None)
            return None if found is None else item_view(found)

    def _find(self, item_id: str) -> dict[str, Any] | None:
        wanted = str(item_id or "")
        return next((item for item in self._items if item["id"] == wanted), None)

    # ------------------------------------------------------------ 写

    def _changed(self) -> None:
        if self.on_change is None:
            return
        try:
            self.on_change(self.items())
        except Exception:  # noqa: BLE001 - 广播失败不该让队列跟着挂
            pass

    def add(
        self,
        *,
        project_id: str,
        title: str,
        output_path: str,
        estimated_bytes: int | None = None,
        encoder: str = "",
        status: str = "queued",
        error_code: str = "",
        error_message: str = "",
        params: dict[str, Any] | None = None,
        duration_sec: float = 0.0,
        bitrate_bps: int | None = None,
    ) -> dict[str, Any]:
        item = {
            "id": self._id_factory(),
            "project_id": str(project_id or ""),
            "title": str(title or ""),
            "status": status if status in QUEUE_STATUSES else "queued",
            "progress": 0,
            "estimated_bytes": None if estimated_bytes is None else int(estimated_bytes),
            "output_path": str(output_path or ""),
            "encoder": str(encoder or ""),
            "error_code": str(error_code or ""),
            "error_message": str(error_message or ""),
            "force_software": False,
            "params": dict(params or {}),
            # 内部字段：供 change_output 重建时复用；item_view() 不外泄。
            "duration_sec": float(duration_sec or 0.0),
            "bitrate_bps": bitrate_bps,
        }
        with self._lock:
            self._items.append(item)
        self._changed()
        return item_view(item)

    def update(self, item_id: str, **fields: Any) -> dict[str, Any] | None:
        with self._lock:
            item = self._find(item_id)
            if item is None:
                return None
            for key, value in fields.items():
                if key in _EDITABLE:
                    item[key] = value
            snapshot = item_view(item)
        self._changed()
        return snapshot

    def change_output(self, item_id: str, output_path: str) -> dict[str, Any] | None:
        """换输出目录：按原条目的内部执行字段重建一条 queued 新条目。

        语义（D15-amend-1）：新条目追加到队尾，原条目若不是终态则置为
        canceled（保留历史）；原条目是 done/failed/canceled 时保持原状态。
        params / duration_sec / bitrate_bps 原样沿用，output_path 只换新值。
        """
        target_path = str(output_path or "").strip()
        if not target_path:
            raise ValueError("输出路径不能为空")
        with self._lock:
            source = self._find(item_id)
            if source is None:
                return None
            params = dict(source.get("params") or {})
            duration_sec = float(source.get("duration_sec") or 0.0)
            if duration_sec <= 0:
                start_ms = float(params.get("start_ms") or 0)
                end_ms = float(params.get("end_ms") or 0)
                if end_ms > start_ms:
                    duration_sec = (end_ms - start_ms) / 1000.0
            bitrate_bps = source.get("bitrate_bps")
            estimated = estimate_output_bytes(duration_sec, bitrate_bps)
            if estimated <= 0:
                estimated = int(source.get("estimated_bytes") or 0)
            if estimated <= 0:
                estimated = estimate_output_bytes(1.0, bitrate_bps)
            new_item = {
                "id": self._id_factory(),
                "project_id": str(source.get("project_id") or ""),
                "title": str(source.get("title") or ""),
                "status": "queued",
                "progress": 0,
                "estimated_bytes": estimated,
                "output_path": target_path,
                "encoder": str(source.get("encoder") or ""),
                "error_code": "",
                "error_message": "",
                "force_software": bool(source.get("force_software")),
                "params": params,
                "duration_sec": duration_sec,
                "bitrate_bps": bitrate_bps,
            }
            if source["status"] in {"queued", "paused"}:
                source["status"] = "canceled"
                source["progress"] = 0
            self._items.append(new_item)
            snapshot = item_view(new_item)
        self._changed()
        return snapshot

    def control(self, item_id: str, action: str) -> dict[str, Any]:
        """六选一。对不存在/终态条目、以及队列边界上的 up/down，一律幂等空操作。"""
        name = str(action or "").strip()
        if name not in QUEUE_ACTIONS:
            raise ValueError(f"未知队列操作：{action}")
        with self._lock:
            if name == "clear_done":
                self._items = [item for item in self._items if item["status"] != "done"]
            else:
                item = self._find(item_id)
                if item is not None:
                    self._apply(item, name)
        self._changed()
        return {"ok": True}

    def _apply(self, item: dict[str, Any], action: str) -> None:
        status = item["status"]
        if action == "pause":
            if status == "queued":
                item["status"] = "paused"
            return
        if action == "resume":
            if status == "paused":
                item["status"] = "queued"
            return
        if action == "cancel":
            if status not in QUEUE_TERMINAL:
                item["status"] = "canceled"
                item["progress"] = 0
            return
        index = next(i for i, other in enumerate(self._items) if other is item)
        target = index - 1 if action == "up" else index + 1
        if 0 <= target < len(self._items):
            self._items[index], self._items[target] = self._items[target], self._items[index]

    def clear_done(self) -> int:
        with self._lock:
            before = len(self._items)
            self._items = [item for item in self._items if item["status"] != "done"]
            removed = before - len(self._items)
        if removed:
            self._changed()
        return removed

    # ------------------------------------------------------------ 软解降级

    @staticmethod
    def _software_retryable(item: dict[str, Any]) -> bool:
        """只有 `HWENC_*` 的失败才值得换 CPU 重跑（D15 §15.3 逐字）。"""
        if item.get("force_software"):
            return False
        if item.get("status") != "failed":
            return False
        return str(item.get("error_code") or "").startswith("HWENC_")

    def retry_software(self, item_id: str = "", *, apply_all_pending: bool = False) -> int:
        """把失败的硬编条目标记为"下次换软编"并重排到队尾；返回真正重排了几条。

        这里**只打 `force_software` 标记，不决定换成哪个软编**：条目上不存编码器名，
        真正取名字的是执行侧（`build_args(..., software_encoder=<探测结果>)`）。
        纯 LGPL 构建里根本没有 `libx264`，在队列里写死它等于把"一键降级"做成
        "一键换成一条必失败的命令"。

        `DISK_FULL` / `UNSUPPORTED_FORMAT` / `FFMPEG_UNKNOWN` **不可软解**，
        单条模式返回 0 且不抛错——那不是错误，是"这条换 CPU 也没用"。
        """
        with self._lock:
            if apply_all_pending:
                targets = [item for item in self._items if self._software_retryable(item)]
            else:
                found = self._find(item_id)
                targets = [found] if found is not None and self._software_retryable(found) else []
            for item in targets:
                item["force_software"] = True
                item["error_code"] = ""
                item["error_message"] = ""
                item["progress"] = 0
                item["status"] = "queued"
                index = next(i for i, other in enumerate(self._items) if other is item)
                self._items.append(self._items.pop(index))
            retried = len(targets)
        if retried:
            self._changed()
        return retried

    # ------------------------------------------------------------ 执行

    def pump(self) -> dict[str, Any] | None:
        """没有 running 条目时，把队首的 `queued` 交给 `launch`。

        队列是**串行**的：一次只跑一条。并发上限由 JobManager 的 heavy 池负责，
        这里再串一道是为了让"优先级重排"有意义——同时跑三条时 up/down 等于没用。
        """
        if self.launch is None:
            return None
        with self._lock:
            if any(item["status"] == "running" for item in self._items):
                return None
            target = next((item for item in self._items if item["status"] == "queued"), None)
            if target is None:
                return None
            target["status"] = "running"
            target["progress"] = 0
            snapshot = item_view(target)
        try:
            self.launch(snapshot)
        except Exception as exc:  # noqa: BLE001 - 起不来要落成 failed，不能永远 running
            self.update(
                snapshot["id"],
                status="failed",
                error_code="INTERNAL",
                error_message=str(exc) or exc.__class__.__name__,
            )
            return None
        self._changed()
        return snapshot


def offset_note(mode: str, delta_ms: int) -> str:
    """导出结果上要多写一句人话，别让用户以为快速模式切得准。"""
    if mode != "fast":
        return ""
    if delta_ms == 0:
        return "快速模式：这次切点正好落在关键帧上，时长与要求一致"
    if delta_ms > 0:
        return f"快速模式：成片比要求长 {delta_ms} ms（切点吸到关键帧，开头会多带一点）"
    return f"快速模式：成片比要求短 {-delta_ms} ms（片尾吸到关键帧）"
