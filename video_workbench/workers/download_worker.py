"""下载 worker：把"一个待下载单位"落成磁盘上的一集（P1-02 / P1-03 / P1-07）。"""

from __future__ import annotations

import shutil
import time
from pathlib import Path
from typing import Any, Callable

from .. import __version__
from ..app.errors import WBError
from ..app.jobs import JobContext
from ..core import downloader as downloader_mod
from ..core.layout import (
    allocate,
    build_sidecar,
    finalize_source,
    find_source,
    read_sidecar,
    source_stem,
    write_sidecar,
)
from ..core.quality_guard import (
    evaluate_post_download,
    evaluate_pre_download,
    label_from_resolution,
    normalize_quality_label,
    quality_rank,
)
from ..infra.db import now_iso
from .download_worker_utils import _eta_text, _speed_text, _upsert_project  # noqa: F401

# 复用门槛：太小说明上次下到一半（或者文件被截断），不能当"已下载"
MIN_REUSE_BYTES = 64 * 1024

CookieProvider = Callable[[], str | None]
Prober = Callable[[Path], Any]
# YouTube 字幕复用回调：(project_id, url, allow_auto) -> 结果摘要或 None。
# 由 service 注入真实 YouTubeClient + _store_subtitles；worker 只负责在正确的时机调用。
YouTubeSubtitleFetcher = Callable[[str, str, bool], dict[str, Any] | None]
# B 站字幕复用回调：(project_id, aid, cid, mode, duration_ms) -> 摘要或 None。
BiliSubtitleFetcher = Callable[..., dict[str, Any] | None]
QualityProber = Callable[[str, int | None], dict[str, Any]]
ProxyCleaner = Callable[[str], Any]
_VIDEO_EXTS = {".mp4", ".mkv", ".flv", ".webm", ".avi", ".mov", ".ts", ".m4v"}

QUALITY_LABELS = {"480P", "720P", "1080P", "1080P+", "4K"}


def watch_url(bvid: str, page: int = 1) -> str:
    """拼出带分P参数的正站地址。用 bvid 而不是用户粘的原链：

    原链可能是短链、可能带一堆追踪参数，甚至可能是合集页。
    下载器只该看到"确定的一集"。
    """
    base = f"https://www.bilibili.com/video/{bvid}"
    return f"{base}?p={int(page)}" if int(page or 1) > 1 else base


def _preferred_source_path(repo: Any, project_id: str) -> str:
    """DB 里这一集源文件的路径——**读侧的权威来源**。取最新一条真实存在的。

    为什么要绕这一圈而不是直接拼文件名：媒体名跟着视频标题走之后，只有下载那一刻写进
    DB 的路径知道文件到底叫什么（UP 中途改标题、撞名追加 " (2)"、改名失败退回暂存名，
    都会让"按标题重算一遍名字"算出另一个答案）。
    """
    try:
        rows = repo.asset_list(project_id)
    except Exception:  # noqa: BLE001 —— 库里读不到不该让下载失败，退回按目录找
        return ""
    for asset in reversed(list(rows or [])):
        if str(asset.get("kind") or "") != "source":
            continue
        path = str(asset.get("path") or "")
        if path and Path(path).is_file():
            return path
    return ""


def _existing_source(repo: Any, project_id: str, layout_root: Path, *, stem: str) -> Path | None:
    """盘上这一集的视频文件；兜底规则只写在 :func:`find_source` 里。"""
    return find_source(layout_root, prefer=_preferred_source_path(repo, project_id), stem=stem)


def _existing_is_same(
    source: Path | None,
    sidecar_path: Path,
    bvid: str,
    cid: int | None,
    *,
    platform: str = "bilibili",
    external_id: str = "",
    quality_requested: str = "",
    prober: Prober | None = None,
) -> bool:
    """目录里那一份是不是就是这一集、文件确实在，且画质满足本次请求（若指定）。

    身份判据是**侧车里的 bvid+cid（YouTube 是 platform+external_id）**；传入
    「quality_requested」时还要过画质关：达标（>=请求且未标 quality_downgraded）
    或显式 source_capped=True 且实得不低于片源上限才复用，旧侧车缺画质字段时
    用「prober(source)」实测宽高兜底推算。
    """
    if source is None or not source.is_file() or source.stat().st_size < MIN_REUSE_BYTES:
        return False
    if not sidecar_path.is_file():
        return False
    data = read_sidecar(sidecar_path)
    if str(platform or "").lower() == "youtube" or external_id:
        matched = str(data.get("platform") or "").lower() == "youtube" and str(
            data.get("external_id") or ""
        ) == str(external_id or "")
    else:
        matched = bool(data) and data.get("bvid") == bvid
        if matched and cid is not None:
            matched = int(data.get("cid") or 0) == int(cid)
    if not matched:
        return False
    if not str(quality_requested or "").strip():
        return True
    return _reuse_quality_ok(data, source, quality_requested, prober)


def _info_value(info: Any, key: str) -> Any:
    if isinstance(info, dict):
        return info.get(key)
    return getattr(info, key, None)


def _reuse_quality_ok(
    data: dict[str, Any],
    source: Path,
    quality_requested: str,
    prober: Prober | None,
) -> bool:
    req_rank = quality_rank(quality_requested)
    if req_rank <= 0:
        return True
    act_label = normalize_quality_label(data.get("quality_actual"))
    act_rank = quality_rank(act_label)
    if act_rank <= 0 and prober is not None:
        try:
            info = prober(source)
            act_label = label_from_resolution(
                _info_value(info, "width"), _info_value(info, "height")
            )
            act_rank = quality_rank(act_label)
        except Exception:  # noqa: BLE001 —— 实测失败不当成达标
            act_rank = 0
    if data.get("source_capped") is True:
        src_max = str(data.get("source_max_quality") or "")
        src_rank = quality_rank(src_max)
        if not src_max or src_rank <= 0 or act_rank <= 0:
            return True
        return act_rank >= src_rank
    if data.get("quality_downgraded") is True:
        return False
    return act_rank >= req_rank


def _reuse_bili_subtitles(
    ctx: JobContext,
    fetcher: BiliSubtitleFetcher | None,
    project_id: str,
    aid: Any,
    cid: Any,
    mode: str,
    duration_ms: int,
) -> dict[str, Any] | None:
    """B 站下载/复用后尝试拉取平台逐句字幕；任何异常只记日志不判下载失败。"""
    if fetcher is None or mode == "off" or not aid or not cid:
        return None
    try:
        result = fetcher(project_id, aid, cid, mode, int(duration_ms or 0))
    except Exception as exc:  # noqa: BLE001 —— 字幕失败不能把下载判负
        ctx.log(f"[bili-sub] 复用平台字幕失败（视频已保留，回落本机转录）：{exc}")
        return None
    if result:
        origin = str(result.get("origin") or "")
        ctx.log(f"[bili-sub] 已复用 B 站平台逐句字幕（{origin}），跳过后续本机转录")
    else:
        ctx.log("[bili-sub] 没有可复用的 B 站平台字幕轨，后续走本机转录")
    return result


def _youtube_target_url(
    payload: dict[str, Any],
    item: dict[str, Any],
    *,
    platform: str,
    external_id: str,
    bvid: str,
    page_no: int,
) -> str:
    """这一集真正要交给 yt-dlp 的 URL（单集/播放列表条目都已由 resolver 展开）。"""
    explicit = str(payload.get("url") or item.get("source_url") or "").strip()
    if explicit:
        return explicit
    if platform == "youtube":
        return f"https://www.youtube.com/watch?v={external_id}"
    return watch_url(bvid, page_no)


def _reuse_youtube_subtitles(
    ctx: JobContext,
    fetcher: YouTubeSubtitleFetcher | None,
    project_id: str,
    url: str,
    allow_auto: bool,
) -> dict[str, Any] | None:
    """尝试复用 YouTube 字幕写 transcript；失败只记日志，不影响已下载的视频。"""
    if fetcher is None:
        return None
    try:
        result = fetcher(project_id, url, allow_auto)
    except Exception as exc:  # noqa: BLE001 —— 字幕失败不能把下载判负
        ctx.log(f"[youtube] 复用字幕失败（视频已保留，可继续走 Whisper）：{exc}")
        return None
    if result:
        origin = str(result.get("origin") or "")
        ctx.log(f"[youtube] 复用字幕成功，跳过 Whisper：{origin or 'subtitle'}")
    else:
        ctx.log("[youtube] 没有可复用的字幕轨，后续交给 Whisper")
    return result


def make_download_handler(
    *,
    repo: Any,
    media_root: str | Path,
    cookie_provider: CookieProvider | None = None,
    prober: Prober | None = None,
    # 抽帧器：签名 (video_path, project_root) -> Path | None。
    # 和 prober 一样从外面注，是为了让"下载"这条链在没装 ffmpeg 的机器上照样跑完，
    # 只是少一张缩略图——缩略图失败从来不该让下载判负。
    thumbs: Callable[[Path, str], Path | None] | None = None,
    downloader: Callable[..., Any] | None = None,
    tool_version: str = __version__,
    # P1-08：兜底后端。backend 是"这一次用哪个"，任务 payload 里的 backend 优先；
    # bbdown_path/bbdown_args 来自配置，只在走 BBDown 时用得上。
    backend: str = "ytdlp",
    bbdown_path: str = "",
    bbdown_args: str = "",
    youtube_cookies_file: str = "",
    proxy: str = "",
    download_settings: Callable[[], Any] | None = None,
    youtube_subtitle_fetcher: YouTubeSubtitleFetcher | None = None,
    # 配置里的 download.yt_dlp_path（原始值，未展开）。留空 = 沿用历史查找链。
    # 放最后是刻意的：前面全是关键字形参，插在中间会撞上按位置传参的调用方。
    yt_dlp_path: str = "",
    # 配置里的 FFmpeg 目录（storage.ffmpeg_dir，可传 getter 现读）。留空 = 不传
    # --ffmpeg-location，交给 downloader 自己按 bundled → PATH 兜底。
    # 同样放最后，理由同上。
    ffmpeg_dir: str | Callable[[], str] = "",
    # Batch 3：B 站画质探测（playurl）与策略/字幕复用开关；均可注入替身离线测试。
    quality_prober: QualityProber | None = None,
    proxy_cleaner: ProxyCleaner | None = None,
    bili_subtitle_fetcher: BiliSubtitleFetcher | None = None,
    quality_downgrade_policy: str = "block",
    bili_subtitle_mode: str = "human_then_ai",
    managed_dir: str | Path | None = None,
) -> Callable[[JobContext, dict[str, Any]], dict[str, Any]]:
    """装配一个 handler。依赖全部在这里注入，测试时换成假的即可。"""
    media_root = str(media_root)
    run_download = downloader or downloader_mod.download

    def handler(ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        # 设置页改代理/cookies 不需要重启：每次任务现读一次配置。
        live_cfg = download_settings() if download_settings is not None else None
        live_cookies = str(getattr(live_cfg, "youtube_cookies_file", "") or "")
        live_proxy = str(getattr(live_cfg, "proxy", "") or "")
        # 与 cookies/proxy 同构：每任务现读一次，不在构造 handler 时快照。
        # 配置对象上**有**这个字段就以它为准——包括它被清成空串：设置页把路径删掉
        # 必须真的回到自动探测，而不是被 `"" or 旧值` 悄悄钉在启动时那个路径上。
        # 只有老配置对象上根本没有这个字段时，才回落到构造时注入的值。
        if live_cfg is not None and hasattr(live_cfg, "yt_dlp_path"):
            live_ytdlp = str(getattr(live_cfg, "yt_dlp_path", "") or "")
        else:
            live_ytdlp = yt_dlp_path
        # bbdown_path / bbdown_args 同理每任务现读：清成空串即回到托管目录自动探测，
        # 让刚一键安装完的 BBDown 无需重启就能在后台下载任务里生效。
        if live_cfg is not None and hasattr(live_cfg, "bbdown_path"):
            live_bbdown_path = str(getattr(live_cfg, "bbdown_path", "") or "")
        else:
            live_bbdown_path = bbdown_path
        if live_cfg is not None and hasattr(live_cfg, "bbdown_args"):
            live_bbdown_args = str(getattr(live_cfg, "bbdown_args", "") or "")
        else:
            live_bbdown_args = bbdown_args
        # FFmpeg 目录同理现读；可传 getter 是为了让设置页改完立刻生效。
        raw_ffmpeg_dir = ffmpeg_dir() if callable(ffmpeg_dir) else str(ffmpeg_dir or "")
        item = payload.get("item") or {}
        platform = str(item.get("platform") or payload.get("platform") or "bilibili").lower()
        bvid = str(item.get("bvid") or payload.get("bvid") or "")
        external_id = str(item.get("external_id") or payload.get("external_id") or "")
        if platform == "youtube" and not external_id:
            raise WBError("VALIDATION", "缺少 YouTube external_id，无法下载")
        if platform != "youtube" and not bvid:
            raise WBError("VALIDATION", "缺少 bvid，无法下载")
        cid = item.get("cid")
        cid = int(cid) if cid not in (None, "") else None
        page_no = int(item.get("page") or payload.get("page") or 1)
        quality = str(payload.get("quality") or "1080P").upper()
        if quality not in QUALITY_LABELS:
            quality = "1080P"
        # 任务里写的后端优先（用户点「用 BBDown 重试」会带 bbdown），否则用配置默认。
        # 认不出的值退回 yt-dlp：宁可下不了，也不能静默换后端。
        if live_cfg is not None and hasattr(live_cfg, "backend"):
            configured_backend = str(getattr(live_cfg, "backend", "") or "")
        else:
            configured_backend = str(backend or "")
        use_backend = str(payload.get("backend") or configured_backend or "ytdlp").strip().lower()
        if use_backend not in downloader_mod.BACKENDS:
            use_backend = "ytdlp"
        if use_backend == "bbdown":
            ctx.log("[bbdown] 本次用 BBDown 下载（yt-dlp 失败后的兜底）")

        raw_explicit = (
            payload.get("url")
            if payload.get("url") not in (None, "")
            else item.get("source_url")
        )
        if raw_explicit not in (None, "") and not isinstance(raw_explicit, str):
            raise WBError("VALIDATION", "下载链接必须是字符串")
        target_url = downloader_mod.validate_download_url(
            raw_explicit
            if isinstance(raw_explicit, str) and raw_explicit != ""
            else (
                f"https://www.youtube.com/watch?v={external_id}"
                if platform == "youtube"
                else watch_url(bvid, page_no)
            )
        )
        ctx.check_cancel()
        ctx.progress(0.02, stage="准备目录")
        # 标题是外部可控字段，清洗与截断都在 source_stem 里收口；目录名和文件名用同一个
        # 来源，避免"目录叫 A、里面的文件叫 B"。
        source_title = str(item.get("title") or payload.get("title") or external_id or bvid)
        source_part = str(item.get("part_title") or "")
        stem = source_stem(source_title, source_part)
        layout = allocate(
            media_root,
            up_name=str(payload.get("up_name") or item.get("up_name") or ""),
            title=source_title,
            collection_title=str(payload.get("collection_title") or ""),
            part_index=page_no
            if int(item.get("page_count") or payload.get("page_count") or 0) > 1
            else None,
            part_title=source_part,
            bvid=bvid,
            cid=cid,
            platform=platform,
            external_id=external_id,
        ).ensure()

        project = _upsert_project(
            repo,
            bvid=bvid,
            platform=platform,
            external_id=external_id,
            source_url=str(
                item.get("source_url")
                or payload.get("source_url")
                or ("" if platform == "youtube" else watch_url(bvid, page_no))
            ),
            # aid（av 号）必须落库：发布笔记时接口要拿它当 oid。
            # 这里曾经漏传，导致所有项目的 wb_project.aid 都是 NULL，
            # 发布一律死在「这条草稿没有 aid，定位不到视频」。
            aid=item.get("aid"),
            cid=cid,
            page_no=page_no,
            title=str(item.get("title") or external_id or bvid),
            up_name=str(payload.get("up_name") or item.get("up_name") or ""),
            up_mid=item.get("up_mid"),
            collection_title=str(payload.get("collection_title") or ""),
            # 合集内顺位由 resolver 的全局 enumerate 给；单稿/多P 是 None。
            collection_index=item.get("collection_index"),
            root_dir=str(layout.root),
            status="downloading",
        )
        project_id = str(project.get("id") or "")

        policy_raw = (
            getattr(live_cfg, "quality_downgrade_policy", quality_downgrade_policy)
            if live_cfg is not None
            else quality_downgrade_policy
        )
        live_policy = str(policy_raw or "block").strip().lower()
        if live_policy not in ("block", "warn"):
            live_policy = "block"
        mode_raw = (
            getattr(live_cfg, "bili_subtitle_mode", bili_subtitle_mode)
            if live_cfg is not None
            else bili_subtitle_mode
        )
        sub_mode = str(mode_raw or "human_then_ai").strip().lower()
        if sub_mode not in ("human_then_ai", "human_only", "off"):
            sub_mode = "human_then_ai"

        existing = _existing_source(repo, project_id, layout.root, stem=stem)
        if _existing_is_same(
            existing,
            layout.sidecar,
            bvid,
            cid,
            platform=platform,
            external_id=external_id,
            quality_requested=quality if platform == "bilibili" else "",
            prober=prober,
        ):
            ctx.log(f"[reuse] 已存在同集文件，跳过下载：{existing.name}")
            _finish_project(repo, project_id, stage="downloaded")
            if platform == "youtube" and not (layout.root / "transcript.json").is_file():
                _reuse_youtube_subtitles(
                    ctx,
                    youtube_subtitle_fetcher,
                    project_id,
                    _youtube_target_url(
                        payload,
                        item,
                        platform=platform,
                        external_id=external_id,
                        bvid=bvid,
                        page_no=page_no,
                    ),
                    bool(payload.get("use_auto_subtitle")),
                )
            elif platform == "bilibili" and not (layout.root / "transcript.json").is_file():
                _reuse_bili_subtitles(
                    ctx,
                    bili_subtitle_fetcher,
                    project_id,
                    item.get("aid") or payload.get("aid") or project.get("aid"),
                    cid or item.get("cid") or project.get("cid"),
                    sub_mode,
                    0,
                )
            reused_sidecar = read_sidecar(layout.sidecar)
            return {
                "project_id": project_id,
                "path": str(existing),
                "reused": True,
                "quality_requested": quality,
                "quality_actual": reused_sidecar.get("quality_actual", ""),
                "quality_downgraded": bool(reused_sidecar.get("quality_downgraded")),
                "source_capped": bool(reused_sidecar.get("source_capped")),
            }
        had_existing = existing is not None and existing.is_file()
        old_source_path = existing

        cookie_file = None
        if platform == "youtube":
            # YouTube 只认设置页选的 cookies.txt（Netscape 格式），与 B 站凭据完全隔离；
            # 绝不走 cookie_provider（那是 B 站 key.bin 的出口）。
            cookie_file = str(live_cookies or youtube_cookies_file or "").strip() or None
            if cookie_file:
                ctx.log("[cookie] 使用 YouTube cookies.txt（与 B 站凭据隔离）")
        elif cookie_provider is not None:
            try:
                cookie_file = cookie_provider()
            except Exception as exc:  # noqa: BLE001 —— 拿不到 Cookie 也要能下低清
                ctx.log(f"[cookie] 登录态不可用，按游客下载：{exc}")

        probe_info: dict[str, Any] = {}
        if platform == "bilibili" and quality_prober is not None:
            try:
                raw_probe = quality_prober(bvid, cid)
                if isinstance(raw_probe, dict):
                    probe_info = raw_probe
            except Exception as exc:  # noqa: BLE001 —— 探测失败容错不阻塞下载
                ctx.log(f"[quality] 下载前画质探测失败（容错继续）：{exc}")
                probe_info = {}
        if platform == "bilibili":
            pre_decision = evaluate_pre_download(
                requested=quality,
                source_max=str(probe_info.get("source_max_quality") or ""),
                available_max=str(probe_info.get("available_max_quality") or ""),
                policy=live_policy,
                logged_in=bool(probe_info.get("logged_in")) or bool(cookie_file),
            )
            if not pre_decision["allowed"]:
                msg = str(pre_decision["message"])
                ctx.log(f"[quality] 下载前拦截可避免降级（不白下糊片）：{msg}")
                _fail_quality_project(repo, project_id, msg)
                raise WBError(str(pre_decision["code"]), msg, retryable=False)

        ctx.progress(0.05, stage="下载中")
        last_reported = 0.0

        # 重下先写进同目录的隔离暂存区：拦截/取消/崩溃都不会覆盖旧源片。
        redownload_dir: Path | None = None
        if had_existing:
            raw_job = str(getattr(ctx, "job_id", "") or "job")
            safe_job = "".join(c if c.isalnum() or c in "-_" else "_" for c in raw_job)[:80] or "job"
            redownload_dir = layout.root / f".redownload-{safe_job}"
            shutil.rmtree(redownload_dir, ignore_errors=True)
            redownload_dir.mkdir(parents=True, exist_ok=True)
        download_home = redownload_dir or layout.root

        def cleanup_redownload() -> None:
            if redownload_dir is not None:
                shutil.rmtree(redownload_dir, ignore_errors=True)

        def on_event(event: dict[str, Any]) -> None:
            nonlocal last_reported
            if event.get("type") != "progress":
                return
            percent = float(event.get("percent") or 0.0)
            now = time.monotonic()
            # 进度事件很密（yt-dlp 每 100ms 一条）。这里限到 ~4Hz 再往上抛，
            # 否则 SSE 会变成"刷屏"，界面反而更难读。
            if now - last_reported < 0.25 and percent < 100.0:
                return
            last_reported = now
            speed = event.get("speed")
            eta = event.get("eta")
            ctx.progress(
                0.05 + percent / 100.0 * 0.9,
                stage=f"下载中 {percent:.1f}%",
                speed=_speed_text(speed),
                eta=_eta_text(eta),
            )

        # 传的是**配置里的原始值**（`yt_dlp_path`），不是已经解析好的 exe（`yt_dlp_bin`）。
        # 这两个形参在 download() 里不是同义词：`yt_dlp_bin` 排在 or 链最前面，非空就
        # 短路掉 find_ytdlp——那会把「填错路径」静默换成 PATH 上那个旧版本，还会跳过
        # 环境变量与 ~ 展开。走 `yt_dlp_path` 才让填错的路径带着清晰原因失败。
        # 只在非空时传：注入的 fake downloader 可能是显式签名，空串时保持调用形状
        # 与加这个参数之前逐字一致（既有测试的 run(**kwargs) 都不受影响）。
        extra: dict[str, Any] = {}
        if live_ytdlp:
            extra["yt_dlp_path"] = live_ytdlp
        # 与 yt_dlp_path / ffmpeg_dir 一致：仅在非空时传托管目录，避免改变显式签名
        # fake downloader 的调用形状（test_download_backend_service 用 _Repo/显式参数）。
        if managed_dir is not None:
            extra["bbdown_managed_dir"] = managed_dir
        # FFmpeg 只在配置里真的指了目录时才传：空目录交给 downloader 自己按
        # bundled → PATH 兜底，别用空串把它那条兜底链堵死。
        if raw_ffmpeg_dir:
            resolved_ffmpeg_dir = downloader_mod.ffmpeg_location(raw_ffmpeg_dir)
            if resolved_ffmpeg_dir:
                extra["ffmpeg_dir"] = resolved_ffmpeg_dir
            else:
                ctx.log(f"[ffmpeg] 配置的目录里没有 ffmpeg：{raw_ffmpeg_dir}，改用自动探测")
        on_proc = getattr(ctx, "register_process", None)
        if callable(on_proc):
            extra["on_proc"] = on_proc
        try:
            result = run_download(
                url=target_url,
                home=download_home,
                quality=quality,
                cookie_file=cookie_file,
                proxy=live_proxy or proxy,
                on_event=on_event,
                cancel=ctx.should_cancel,
                need_bytes=int(payload.get("need_bytes") or 0),
                backend=use_backend,
                bbdown_bin=live_bbdown_path,
                bbdown_args=live_bbdown_args,
                **extra,
            )
        except WBError as exc:
            cleanup_redownload()
            _mark_failed(repo, project_id, "下载失败")
            # 失败原因得能看见：detail 里是 yt-dlp 最后几十行输出，不写进日志的话
            # 用户只看到「yt-dlp 执行失败」六个字，既不知道是登录态还是网络。
            tail = str(getattr(exc, "detail", "") or "").strip()
            for line in tail.splitlines()[-12:]:
                ctx.log(f"[{exc.code}] {line}")
            raise
        except BaseException:
            cleanup_redownload()
            raise

        preserve_redownload = False
        try:
            try:
                ctx.check_cancel()
            except BaseException:
                cleanup_redownload()
                raise
            ctx.progress(0.96, stage="写入元信息")
            # 改名只在这一步、只有一个归属：下载器全程写暂存名 source.<ext>（断点续传的
            # .part 名要稳定），下完之后换成视频标题。**以 result.path 为唯一真相**，
            # 不按 mtime / 体积去猜产物——名字跟标题走之后，那些启发式会从兜底变成主路径，
            # 有把 B 视频记到 A 项目名下且不报错的风险。
            raw_path = Path(str(result.path))
            asset_fields: dict[str, Any] = {"bytes": raw_path.stat().st_size}
            probed_w = probed_h = 0
            if prober is not None:
                try:
                    info = prober(raw_path)
                    asset_fields.update(_probe_fields(info))
                    probed_w = int(asset_fields.get("width") or 0)
                    probed_h = int(asset_fields.get("height") or 0)
                except Exception as exc:  # noqa: BLE001 —— 元信息失败不该让下载判负
                    ctx.log(f"[probe] 读取视频信息失败（不影响下载）：{exc}")

            # 实测宽高优先：宽银幕 1920x720 不能被 yt-dlp 的 height=720 误压成 720P。
            if probed_w > 0 and probed_h > 0:
                actual_label = label_from_resolution(probed_w, probed_h)
            else:
                actual_label = normalize_quality_label(getattr(result, "quality_actual", ""))
            source_max_label = str(probe_info.get("source_max_quality") or "")
            if platform == "bilibili":
                decision = evaluate_post_download(
                    requested=quality,
                    actual=actual_label,
                    source_max=source_max_label,
                    available_max=str(probe_info.get("available_max_quality") or ""),
                    format_id=str(getattr(result, "format_id", "") or ""),
                    policy=live_policy,
                    logged_in=bool(probe_info.get("logged_in")) or bool(cookie_file),
                )
            else:
                decision = {
                    "allowed": True,
                    "kind": "ok",
                    "source_capped": False,
                    "quality_downgraded": False,
                    "source_max_quality": "",
                    "quality_actual": actual_label,
                    "code": "",
                    "message": "",
                }
            if not decision["allowed"]:
                msg = str(decision["message"])
                ctx.log(f"[quality] 下载后拦截可避免降级，仅删除本次临时下载文件：{msg}")
                try:
                    raw_path.unlink(missing_ok=True)
                except OSError as exc:
                    ctx.log(f"[quality] 删除本次临时文件失败：{raw_path}（{exc}）")
                if not had_existing or old_source_path is None or not old_source_path.is_file():
                    try:
                        layout.sidecar.unlink(missing_ok=True)
                    except OSError as exc:
                        ctx.log(f"[quality] 清理侧车失败：{exc}")
                cleanup_redownload()
                _fail_quality_project(repo, project_id, msg)
                raise WBError(str(decision["code"]), msg, retryable=False)

            # 确认放行后再正式命名落位（拦截路径不触碰旧源片与旧侧车）。
            source_path = finalize_source(
                layout.root,
                raw_path,
                stem=stem,
                source_root=redownload_dir,
            )
            if redownload_dir is not None:
                if source_path.parent != layout.root:
                    preserve_redownload = True
                    raise WBError(
                        "PROCESS_FAILED",
                        f"重下产物未能原子落位，已保留暂存文件：{source_path}",
                        retryable=False,
                    )
                # 旧源与旧侧车在原处，新片已经原子覆盖正式路径；暂存目录此时为空。
                shutil.rmtree(redownload_dir, ignore_errors=True)
        except BaseException:
            if redownload_dir is not None and not preserve_redownload:
                cleanup_redownload()
            raise

        if source_path.name != raw_path.name:
            ctx.log(f"[name] 源文件命名为：{source_path.name}")
        if decision.get("message"):
            ctx.log(f"[quality] {decision['message']}")

        sidecar = build_sidecar(
            bvid=bvid,
            platform=platform,
            external_id=external_id,
            source_url=str(payload.get("url") or item.get("source_url") or ""),
            chapters=list(item.get("chapters") or []),
            aid=item.get("aid"),
            cid=cid,
            page=page_no,
            title=str(item.get("title") or external_id or bvid),
            up=str(payload.get("up_name") or item.get("up_name") or ""),
            collection=str(payload.get("collection_title") or ""),
            quality_requested=quality,
            quality_actual=str(decision.get("quality_actual") or actual_label or ""),
            url=str(
                payload.get("url")
                or item.get("source_url")
                or ("" if platform == "youtube" else watch_url(bvid, page_no))
            ),
            downloaded_at=now_iso(),
            tool_version=tool_version,
        )
        sidecar["source_capped"] = bool(decision.get("source_capped"))
        sidecar["source_max_quality"] = str(decision.get("source_max_quality") or "")
        sidecar["quality_downgraded"] = bool(decision.get("quality_downgraded"))
        write_sidecar(layout, sidecar)

        # 高画质覆盖联动：清旧编辑代理 + 清扩展名不同的旧源视频残留（绝不碰字幕/笔记/候选）。
        if had_existing:
            if proxy_cleaner is not None:
                try:
                    proxy_cleaner(project_id)
                except Exception as exc:  # noqa: BLE001 —— 清代理失败不判下载失败
                    ctx.log(f"[proxy] 清理旧代理失败（不影响下载结果）：{exc}")
            new_resolved = source_path.resolve()
            for old_file in list(layout.root.iterdir()):
                try:
                    if not old_file.is_file() or old_file.suffix.lower() not in _VIDEO_EXTS:
                        continue
                    if old_file.resolve() == new_resolved:
                        continue
                    is_old_source = (
                        old_source_path is not None
                        and old_file.resolve() == old_source_path.resolve()
                    ) or old_file.stem in {stem, "source", source_stem(source_title, source_part)}
                    if is_old_source:
                        old_file.unlink(missing_ok=True)
                        ctx.log(f"[source] 已清理覆盖后的旧源视频残留：{old_file.name}")
                except OSError as exc:
                    ctx.log(f"[source] 清理旧源视频失败（不影响下载）：{old_file.name}（{exc}）")

        # 单例 kind：身份键不含 path，改名不会留下第二行指向死文件的"原始视频"。
        repo.asset_upsert_singleton(project_id, "source", str(source_path), **asset_fields)

        # 缩略图放在 source 之后：列表页没有缩略图也能用，但有了它一眼能认出来。
        # 这一步失败只记日志——P1 的验收要的是"下载成功且文件在位"。
        if thumbs is not None:
            try:
                thumb = thumbs(source_path, str(layout.root))
            except Exception as exc:  # noqa: BLE001
                thumb = None
                ctx.log(f"[thumb] 抽帧失败（不影响下载）：{exc}")
            if thumb is not None:
                try:
                    repo.asset_upsert(
                        project_id, "thumb", str(thumb), bytes=Path(thumb).stat().st_size
                    )
                except Exception as exc:  # noqa: BLE001
                    ctx.log(f"[thumb] 记录缩略图失败：{exc}")

        _finish_project(repo, project_id, stage="downloaded")
        subtitle_result: dict[str, Any] | None = None
        if platform == "youtube" and not (layout.root / "transcript.json").is_file():
            subtitle_result = _reuse_youtube_subtitles(
                ctx,
                youtube_subtitle_fetcher,
                project_id,
                _youtube_target_url(
                    payload,
                    item,
                    platform=platform,
                    external_id=external_id,
                    bvid=bvid,
                    page_no=page_no,
                ),
                bool(payload.get("use_auto_subtitle")),
            )
        elif platform == "bilibili" and not (layout.root / "transcript.json").is_file():
            subtitle_result = _reuse_bili_subtitles(
                ctx,
                bili_subtitle_fetcher,
                project_id,
                item.get("aid") or payload.get("aid") or project.get("aid"),
                cid or item.get("cid") or project.get("cid"),
                sub_mode,
                int(asset_fields.get("duration_ms") or 0),
            )
        ctx.progress(1.0, stage="完成")
        return {
            "project_id": project_id,
            "path": str(source_path),
            "reused": False,
            "quality_requested": quality,
            "quality_actual": str(decision.get("quality_actual") or actual_label or ""),
            "quality_downgraded": bool(decision.get("quality_downgraded")),
            "source_capped": bool(decision.get("source_capped")),
            "quality_message": str(decision.get("message") or ""),
            "elapsed_s": getattr(result, "elapsed_s", None),
            "batch_id": payload.get("batch_id"),
            "subtitle": subtitle_result,
        }

    return handler


# ------------------------------------------------------------------ 小工具


def _probe_fields(info: Any) -> dict[str, Any]:
    """把 MediaInfo（或任何有同名属性的对象）摊成 asset 列。"""
    fields: dict[str, Any] = {}
    mapping = {
        "duration_ms": "duration_ms",
        "width": "width",
        "height": "height",
        "fps": "fps",
        "vcodec": "vcodec",
        "acodec": "acodec",
    }
    for attr, column in mapping.items():
        value = _info_value(info, attr)
        if value not in (None, ""):
            fields[column] = value
    return fields


_DOWNSTREAM_STAGES = {"transcribed", "subtitle", "summarized", "clipped", "merged", "published"}


def _fail_quality_project(repo: Any, project_id: str, message: str) -> None:
    """画质拦截报错：标记失败，但绝不把已进入下游阶段的 stage 倒退回 new。"""
    getter = getattr(repo, "project_get", None)
    cur = (getter(project_id) or {}).get("stage") if callable(getter) else None
    fields: dict[str, Any] = {"status": "failed", "error": message}
    if str(cur or "") not in _DOWNSTREAM_STAGES:
        fields["stage"] = "new"
    try:
        repo.project_update(project_id, **fields)
    except Exception:  # noqa: BLE001
        _mark_failed(repo, project_id, message)


def _finish_project(repo: Any, project_id: str, *, stage: str) -> None:
    if not project_id:
        return
    getter = getattr(repo, "project_get", None)
    cur = (getter(project_id) or {}).get("stage") if callable(getter) else None
    if str(cur or "") in _DOWNSTREAM_STAGES:
        repo.project_update(project_id, status="ready", error=None)
        return
    repo.project_update(project_id, stage=stage, status="ready", error=None)


def _mark_failed(repo: Any, project_id: str, message: str) -> None:
    if not project_id:
        return
    repo.project_update(project_id, status="failed", error=message)
