/**
 * VideoPlayer.tsx —— 字幕台 / 切片台共用的统一视频播放器（Post-M6 B3）。
 * ---------------------------------------------------------------------------
 * 播放链路只走 window.wbDesktop.mediaUrl(absPath) 的 wb-media:// 206 Range，
 * 不新开任何本地 HTTP 端口。代理优先、原片兜底；代理状态来自 media.proxy.status
 * 的 RPC 快照与同名事件。字幕叠字、试看片段、倍速（Radix Select）、静音、
 * 可拖拽进度条与双向时间轴同步（wb:player-time / wb:timeline-seek）都在这里。
 *
 * 纯逻辑（媒体源解析 / 当前句 / 时间码）在 video-player-logic.ts，本文件只做接线。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { Pause, Play, RotateCcw, RotateCw, Volume2, VolumeX } from "lucide-react";

import type { MediaProxyStatus } from "../../shared/ipc-contract";
import { Select } from "./ui/Select";
import { t, type I18nKey } from "../i18n";
import { PROXY_TOOLTIP } from "../pages/library-logic";
import { resolveUnknownError } from "../i18n/error-message";
import { callRawRpc, callRpc, hasDesktopBridge } from "../system/rpc";
import {
  PLAYBACK_RATES,
  clampPlaybackRate,
  extractLibrarySourcePath,
  formatPlayerTimecode,
  resolveMultiRangeAdvance,
  resolveMultiRangeProgress,
  resolvePlaybackDuration,
  resolvePlaybackMedia,
  shouldStopAtSegmentEnd,
  type PlaybackProxyState,
} from "./video-player-logic";
import "../styles/timeline.css";

/** 代理状态角标文案（显式列表才能过 I18nKey 的编译期校验）。 */
const PROXY_STATE_KEYS: Record<PlaybackProxyState, I18nKey> = {
  none: "player.proxy.state.none",
  queued: "player.proxy.state.queued",
  building: "player.proxy.state.building",
  ready: "player.proxy.state.ready",
  error: "player.proxy.state.error",
};

/**
 * 快退 / 快进的真实跳转量。按钮上的可见秒数由它派生，
 * 改这一处，箭头图标旁的 `-5s` / `+5s` 跟着变，不会再出现「图标写着 5 秒、实际跳 10 秒」。
 */
const SKIP_MS = 5000;
const SKIP_SECONDS = Math.round(SKIP_MS / 1000);

export interface VideoSegmentRange {
  startMs: number;
  endMs: number;
  label?: string;
}

export interface VideoSeekRequest {
  ms: number;
  seq: number;
  autoplay?: boolean;
}

export interface VideoPlayerProps {
  projectId: string;
  /** 原片绝对路径；为空时从 library.get 的 source 资产兜底。 */
  sourcePath?: string;
  /** 项目时长兜底（视频 metadata 尚未加载时用于时间码与进度条）。 */
  durationMs?: number;
  /** 外部定位请求：seq 变化即执行一次。 */
  seekRequest?: VideoSeekRequest | null;
  /** 字幕叠字：当前句文本。 */
  subtitleText?: string;
  /** 试看片段（切片台候选 / 字幕区间）；null 表示不显示区间。 */
  segmentRange?: VideoSegmentRange | null;
  /**
   * 多段试看（长录播 Batch 5）：给了就在「去水版」下按「段内播、段尾跳下一段」播放。
   * 缺省 / 空数组时行为与改动前逐字一致。
   */
  segmentRanges?: VideoSegmentRange[] | null;
  /** 当前激活子段下标（上层持有，便于与时间轴 / 子段清单联动）。 */
  activeRangeIndex?: number;
  onActiveRangeChange?: (index: number) => void;
  /** 试看模式：compacted = 按子段跳播；original = 整章连续播。 */
  playbackMode?: "compacted" | "original";
  onPlaybackModeChange?: (mode: "compacted" | "original") => void;
  /** 播放时间回调（毫秒）。 */
  onTimeUpdate?: (ms: number) => void;
  /** 竖屏安全区参考线：占容器高度的比例（0–1）；null / 缺省表示不画。 */
  safeArea?: { top: number; bottom: number } | null;
  testId?: string;
  className?: string;
}

export function VideoPlayer({
  projectId,
  sourcePath = "",
  durationMs = 0,
  seekRequest = null,
  subtitleText = "",
  segmentRange = null,
  segmentRanges = null,
  activeRangeIndex = 0,
  onActiveRangeChange,
  playbackMode = "compacted",
  onPlaybackModeChange,
  onTimeUpdate,
  safeArea = null,
  testId = "wb-video-player",
  className,
}: VideoPlayerProps): ReactNode {
  const [resolvedSource, setResolvedSource] = useState<string>(sourcePath);
  const [proxy, setProxy] = useState<MediaProxyStatus | null>(null);
  const [preferProxy, setPreferProxy] = useState<boolean>(true);
  const [currentMs, setCurrentMs] = useState<number>(0);
  const [videoDurationMs, setVideoDurationMs] = useState<number>(0);
  const [playing, setPlaying] = useState<boolean>(false);
  const [muted, setMuted] = useState<boolean>(false);
  const [rate, setRate] = useState<number>(1);
  const [notice, setNotice] = useState<string>("");
  const [actionError, setActionError] = useState<string>("");
  const [mediaError, setMediaError] = useState<string>("");
  const [dragging, setDragging] = useState<boolean>(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const seekRef = useRef<HTMLDivElement | null>(null);
  const pendingSeekRef = useRef<number | null>(null);
  const pendingPlayRef = useRef<boolean>(false);
  const currentMsRef = useRef<number>(0);
  const previewingRef = useRef<boolean>(false);
  const onTimeUpdateRef = useRef<VideoPlayerProps["onTimeUpdate"]>(onTimeUpdate);
  const totalMsRef = useRef<number>(0);
  const lastSrcRef = useRef<string>("");

  onTimeUpdateRef.current = onTimeUpdate;

  /* ------------------------------------------------------------ 原片路径兜底 */

  useEffect(() => {
    if (sourcePath) {
      setResolvedSource(sourcePath);
      return;
    }
    if (!projectId || !hasDesktopBridge()) {
      setResolvedSource("");
      return;
    }
    let alive = true;
    void callRawRpc("library.get", { id: projectId })
      .then((raw) => {
        if (!alive) return;
        setResolvedSource(extractLibrarySourcePath(raw));
      })
      .catch(() => {
        if (alive) setResolvedSource("");
      });
    return () => {
      alive = false;
    };
  }, [projectId, sourcePath]);

  /* -------------------------------------------------------------- 代理状态 */

  const refreshProxy = useCallback((): void => {
    if (!projectId || !hasDesktopBridge()) {
      setProxy(null);
      return;
    }
    void callRpc("media.proxy.status", { project_id: projectId })
      .then((status) => setProxy(status))
      .catch(() => setProxy(null));
  }, [projectId]);

  useEffect(() => {
    setProxy(null);
    refreshProxy();
    const bridge = typeof window !== "undefined" ? window.wbDesktop : undefined;
    const off = bridge?.onEvent
      ? bridge.onEvent((event) => {
          if (event.name !== "media.proxy.status") return;
          const payload = event.payload as MediaProxyStatus;
          if (!payload || payload.project_id !== projectId) return;
          // 事件载荷不经过 shell-ipc 的 RPC 白名单；代理就绪时只补一次 status
          // RPC，让主进程先把 proxy_path 写进 wb-media 的 allowFile 再切源。
          if (payload.status === "ready") {
            refreshProxy();
            return;
          }
          setProxy(payload);
        })
      : null;
    return () => {
      if (typeof off === "function") off();
    };
  }, [projectId, refreshProxy]);

  /* ---------------------------------------------------------- 媒体源投影 */

  const media = useMemo(
    () => resolvePlaybackMedia({ sourcePath: resolvedSource, proxyStatus: proxy, preferProxy }),
    [resolvedSource, proxy, preferProxy],
  );

  const mediaSrc = useMemo(() => {
    if (!media.activePath) return "";
    const bridge = typeof window !== "undefined" ? window.wbDesktop : undefined;
    return bridge?.mediaUrl ? bridge.mediaUrl(media.activePath) : "";
  }, [media.activePath]);

  const totalMs = resolvePlaybackDuration(videoDurationMs, durationMs);
  totalMsRef.current = totalMs;

  /* -------------------------------------------------------------- 时间广播 */

  const emitTime = useCallback(
    (ms: number): void => {
      const next = Math.max(0, Math.round(ms));
      currentMsRef.current = next;
      setCurrentMs(next);
      onTimeUpdateRef.current?.(next);
      if (typeof window !== "undefined" && projectId) {
        window.dispatchEvent(
          new CustomEvent("wb:player-time", { detail: { projectId, timeSec: next / 1000 } }),
        );
      }
    },
    [projectId],
  );

  const seekTo = useCallback(
    (ms: number, options?: { autoplay?: boolean; emit?: boolean }): void => {
      const bounded = Math.max(0, Math.round(Number.isFinite(ms) ? ms : 0));
      if (options?.emit !== false) emitTime(bounded);
      const video = videoRef.current;
      if (!video) return;
      if (video.readyState < 1) {
        pendingSeekRef.current = bounded;
        if (options?.autoplay) pendingPlayRef.current = true;
        return;
      }
      try {
        video.currentTime = bounded / 1000;
      } catch {
        pendingSeekRef.current = bounded;
      }
      if (options?.autoplay) {
        void video.play().catch(() => undefined);
      }
    },
    [emitTime],
  );

  /* ------------------------------------------------------------ 外部定位 */

  const seekSeq = seekRequest?.seq ?? 0;
  useEffect(() => {
    if (!seekRequest) return;
    seekTo(seekRequest.ms, { autoplay: seekRequest.autoplay });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seekSeq]);

  /* ---------------------------------------------------------- 多段跳播（Batch 5） */

  /** 去水版才按子段跳；原章模式下即使给了 segmentRanges 也按整章连续播。 */
  const multiRanges = useMemo<VideoSegmentRange[] | null>(() => {
    if (playbackMode !== "compacted") return null;
    const list = segmentRanges ?? null;
    // 单段候选没有「跳播」这回事：给一段就是普通试看，别让 rAF 白转、开关白露。
    if (!list || list.length <= 1) return null;
    return list.filter((item) => Number.isFinite(item.startMs) && Number.isFinite(item.endMs) && item.endMs > item.startMs);
  }, [segmentRanges, playbackMode]);

  const multiRangesRef = useRef<VideoSegmentRange[] | null>(null);
  multiRangesRef.current = multiRanges && multiRanges.length > 0 ? multiRanges : null;
  const [liveIndex, setLiveIndex] = useState<number>(activeRangeIndex);
  const liveIndexRef = useRef<number>(activeRangeIndex);
  liveIndexRef.current = liveIndex;
  const onActiveRangeChangeRef = useRef<VideoPlayerProps["onActiveRangeChange"]>(onActiveRangeChange);
  onActiveRangeChangeRef.current = onActiveRangeChange;

  /* 上层换了下标（点子段清单 / 时间轴）才覆盖内部推进出来的下标，避免互相打架。 */
  useEffect(() => {
    setLiveIndex(activeRangeIndex);
  }, [activeRangeIndex]);

  /**
   * rAF 盯 currentTime：原生 timeupdate 只有约 4Hz，20ms 的段尾容差会漏，
   * 所以多段试看必须自己按帧看。播到段尾就跳到下一段起点，最后一段停。
   */
  useEffect(() => {
    // 暂停时不空转：没有多段可跳、或播放器没在播，就别起 rAF。
    if (!playing || !multiRanges || multiRanges.length <= 1) return;
    let raf = 0;
    const tick = (): void => {
      const video = videoRef.current;
      const ranges = multiRangesRef.current;
      if (video && ranges && ranges.length > 0 && !video.paused && !video.seeking) {
        const advance = resolveMultiRangeAdvance(ranges, liveIndexRef.current, video.currentTime * 1000);
        if (advance.seekMs !== null) {
          liveIndexRef.current = advance.nextIndex;
          setLiveIndex(advance.nextIndex);
          onActiveRangeChangeRef.current?.(advance.nextIndex);
          emitTime(advance.seekMs);
          try {
            video.currentTime = advance.seekMs / 1000;
          } catch {
            /* 个别容器在快速连跳时会拒一次，下一帧再试 */
          }
        } else if (advance.stop) {
          video.pause();
        }
      }
      raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => { window.cancelAnimationFrame(raf); };
  }, [multiRanges, emitTime, playing]);

  /* ------------------------------------------------- 时间轴双向同步（收） */

  useEffect(() => {
    const onTimelineSeek = (event: Event): void => {
      const detail = (event as CustomEvent<{ projectId?: string; timeSec?: number }>).detail;
      if (!detail || detail.projectId !== projectId) return;
      if (typeof detail.timeSec !== "number" || !Number.isFinite(detail.timeSec)) return;
      const targetMs = Math.max(0, detail.timeSec * 1000);
      const actualMs = (videoRef.current?.currentTime ?? currentMsRef.current / 1000) * 1000;
      if (Math.abs(actualMs - targetMs) < 80) return;
      seekTo(targetMs, { emit: true });
    };
    window.addEventListener("wb:timeline-seek", onTimelineSeek);
    return () => window.removeEventListener("wb:timeline-seek", onTimelineSeek);
  }, [projectId, seekTo]);

  /* ------------------------------------------------------------ 媒体事件 */

  const handleLoadedMetadata = (): void => {
    const video = videoRef.current;
    if (!video) return;
    if (Number.isFinite(video.duration) && video.duration > 0) {
      setVideoDurationMs(Math.round(video.duration * 1000));
    }
    if (pendingSeekRef.current !== null) {
      const target = pendingSeekRef.current;
      pendingSeekRef.current = null;
      try {
        video.currentTime = target / 1000;
      } catch {
        /* metadata 刚就绪时个别容器会拒绝一次，下一次 seek 会重试 */
      }
    }
    if (pendingPlayRef.current) {
      pendingPlayRef.current = false;
      void video.play().catch(() => undefined);
    }
  };

  const handleTimeUpdate = (): void => {
    const video = videoRef.current;
    if (!video) return;
    const ms = video.currentTime * 1000;
    emitTime(ms);
    // 多段试看期间由 rAF 接管段尾判定，这里只保留单段试看的旧行为。
    if (multiRangesRef.current && multiRangesRef.current.length > 0) return;
    if (previewingRef.current && shouldStopAtSegmentEnd(ms, segmentRange)) {
      previewingRef.current = false;
      video.pause();
    }
  };

  const handleMediaError = (): void => {
    const video = videoRef.current;
    if (!video || !mediaSrc) return;
    const code = video.error?.code;
    setMediaError(code ? "MEDIA_ELEMENT_ERROR:" + String(code) : t("player.error.unknown"));
  };

  /* ------------------------------------------------------------ 播放控制 */

  const togglePlay = (): void => {
    const video = videoRef.current;
    if (!video || !media.activePath) return;
    if (video.paused) void video.play().catch(() => undefined);
    else video.pause();
  };

  const stepBy = (deltaMs: number): void => {
    seekTo(currentMsRef.current + deltaMs, { emit: true });
  };

  const previewSegment = (): void => {
    const multi = multiRangesRef.current;
    if (multi && multi.length > 0) {
      const index = Math.max(0, Math.min(multi.length - 1, liveIndexRef.current));
      previewingRef.current = true;
      seekTo(multi[index].startMs, { autoplay: true });
      return;
    }
    if (!segmentRange || segmentRange.endMs <= segmentRange.startMs) return;
    previewingRef.current = true;
    seekTo(segmentRange.startMs, { autoplay: true });
  };

  const ensureProxy = (): void => {
    if (!projectId) return;
    setActionError("");
    setNotice(t("player.proxy.submitted"));
    void callRawRpc("media.proxy.ensure", { project_id: projectId, force: false })
      .then((raw) => {
        const jobId = raw && typeof raw === "object" ? (raw as { job_id?: unknown }).job_id : "";
        if (!jobId) setNotice("");
        refreshProxy();
      })
      .catch((caught: unknown) => {
        setNotice("");
        setActionError(resolveUnknownError(caught));
      });
  };

  const reloadMedia = (): void => {
    setMediaError("");
    const video = videoRef.current;
    if (video) video.load();
  };

  /* ------------------------------------------------------------ 进度条拖拽 */

  const seekFromClientX = (clientX: number): void => {
    const node = seekRef.current;
    if (!node || totalMsRef.current <= 0) return;
    const rect = node.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    seekTo(ratio * totalMsRef.current, { emit: true });
  };

  const onSeekPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    setDragging(true);
    event.currentTarget.setPointerCapture(event.pointerId);
    seekFromClientX(event.clientX);
  };

  const onSeekPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!dragging) return;
    seekFromClientX(event.clientX);
  };

  const onSeekPointerUp = (event: ReactPointerEvent<HTMLDivElement>): void => {
    setDragging(false);
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      /* 指针已经释放 */
    }
  };

  const onSeekKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    stepBy(event.key === "ArrowLeft" ? -1000 : 1000);
  };

  /* ------------------------------------------------------------- 派生展示 */

  const progressPercent = totalMs > 0 ? Math.max(0, Math.min(100, (currentMs / totalMs) * 100)) : 0;
  const rangeStart = segmentRange ? Math.max(0, Math.min(totalMs || segmentRange.startMs, segmentRange.startMs)) : 0;
  const rangeEnd = segmentRange ? Math.max(rangeStart, Math.min(totalMs || segmentRange.endMs, segmentRange.endMs)) : 0;
  const rangeLeft = totalMs > 0 ? (rangeStart / totalMs) * 100 : 0;
  const rangeWidth = totalMs > 0 ? Math.max(0, ((rangeEnd - rangeStart) / totalMs) * 100) : 0;
  const activeLine = useMemo(
    () => (subtitleText.trim() ? subtitleText.trim() : ""),
    [subtitleText],
  );
  const sourceBadgeKey: I18nKey =
    media.activeKind === "proxy"
      ? "player.source.badge.proxy"
      : media.activeKind === "source"
        ? "player.source.badge.source"
        : "player.source.badge.none";
  const multiProgress = useMemo(
    () =>
      multiRanges && multiRanges.length > 0
        ? resolveMultiRangeProgress(multiRanges, liveIndex, currentMs)
        : null,
    [multiRanges, liveIndex, currentMs],
  );
  /** 超过 30 分钟的长片在代理未就绪时提示：多段跳播每次都要重新缓冲。 */
  const longFormProxyHint = totalMs > 1_800_000 && media.canGenerateProxy;
  const showModeToggle = Boolean(segmentRanges && segmentRanges.length > 1);

  /* ------------------------------------------------------------- 项目切换 */

  useEffect(() => {
    setCurrentMs(0);
    currentMsRef.current = 0;
    setVideoDurationMs(0);
    setPreferProxy(true);
    setMediaError("");
    setNotice("");
    setActionError("");
    previewingRef.current = false;
  }, [projectId]);

  // 代理就绪 / 切回原片会换 src：保留播放位置与播放状态，避免切源从 0 开始。
  useEffect(() => {
    if (!mediaSrc || mediaSrc === lastSrcRef.current) return;
    lastSrcRef.current = mediaSrc;
    const video = videoRef.current;
    const resumeAt = currentMsRef.current;
    pendingSeekRef.current = resumeAt > 0 ? resumeAt : null;
    if (video && !video.paused) pendingPlayRef.current = true;
  }, [mediaSrc]);

  return (
    <div
      className={["wb-player", className].filter(Boolean).join(" ")}
      data-testid={testId}
      data-media-kind={media.activeKind}
      data-media-path={media.activePath}
    >
      <div className="wb-player__head">
        <div className="wb-player__badges">
          <span className="wb-player__badge" data-tone={media.activeKind === "proxy" ? "accent" : "muted"}>
            {t(sourceBadgeKey)}
          </span>
          {media.proxyState !== "none" && media.proxyState !== "ready" ? (
            <span className="wb-player__badge" data-tone={media.proxyState === "error" ? "danger" : "warn"}>
              {media.proxyState === "building"
                ? t("player.proxy.building", { percent: media.proxyPercent })
                : t(PROXY_STATE_KEYS[media.proxyState])}
            </span>
          ) : null}
          {multiProgress ? (
            <span className="wb-player__badge" data-tone="accent" data-testid="wb-player-multi-progress">
              {t("player.segment.progress", {
                elapsed: formatPlayerTimecode(multiProgress.elapsedMs),
                total: formatPlayerTimecode(multiProgress.totalMs),
                index: multiProgress.index,
                count: multiProgress.count,
              })}
            </span>
          ) : null}
          {longFormProxyHint ? (
            /* 胶囊只留短句，完整说明放 title：1100px 窄宽下才不会被硬截断成半句话。 */
            <span
              className="wb-player__badge"
              data-tone="warn"
              data-testid="wb-player-proxy-hint"
              title={t("player.segment.proxyHint.title")}
            >
              {t("player.segment.proxyHint")}
            </span>
          ) : null}
          {notice ? <span className="wb-player__notice" role="status">{notice}</span> : null}
          {actionError ? <span className="wb-player__notice" data-tone="danger" role="alert">{actionError}</span> : null}
        </div>
        <div className="wb-player__head-actions">
          {showModeToggle ? (
            <div className="wb-player__modes" role="group" aria-label={t("player.segment.mode")}>
              <button
                type="button"
                className="wb-button wb-button--ghost"
                data-testid="wb-player-mode-compacted"
                aria-pressed={playbackMode === "compacted"}
                onClick={() => onPlaybackModeChange?.("compacted")}
              >
                {t("player.segment.compacted")}
              </button>
              <button
                type="button"
                className="wb-button wb-button--ghost"
                data-testid="wb-player-mode-original"
                aria-pressed={playbackMode === "original"}
                onClick={() => onPlaybackModeChange?.("original")}
              >
                {t("player.segment.original")}
              </button>
            </div>
          ) : null}
          {media.canSwitchSource && media.activeKind === "proxy" ? (
            <button type="button" className="wb-button wb-button--secondary" data-testid="wb-player-switch-source" onClick={() => setPreferProxy(false)}>
              {t("player.switch.source")}
            </button>
          ) : null}
          {media.canSwitchProxy && media.activeKind === "source" ? (
            <button type="button" className="wb-button wb-button--secondary" data-testid="wb-player-switch-proxy" onClick={() => setPreferProxy(true)}>
              {t("player.switch.proxy")}
            </button>
          ) : null}
          {media.canGenerateProxy ? (
            <button
              type="button"
              className="wb-button wb-button--secondary"
              data-testid="wb-player-generate-proxy"
              title={t(PROXY_TOOLTIP)}
              onClick={ensureProxy}
            >
              {t("player.proxy.ensure")}
            </button>
          ) : null}
        </div>
      </div>

      <div className="wb-player__stage" data-empty-source={!media.activePath ? "true" : "false"}>
        <video
          ref={videoRef}
          className="wb-player__video"
          data-testid="wb-video-el"
          src={mediaSrc || undefined}
          preload="metadata"
          playsInline
          muted={muted}
          aria-label={t("player.video.label")}
          onLoadedMetadata={handleLoadedMetadata}
          onDurationChange={handleLoadedMetadata}
          onTimeUpdate={handleTimeUpdate}
          onPlay={() => setPlaying(true)}
          onPause={() => {
            setPlaying(false);
            previewingRef.current = false;
          }}
          onEnded={() => setPlaying(false)}
          onError={handleMediaError}
        />
        {safeArea ? (
          <>
            <div
              className="wb-player__safe-area"
              data-edge="top"
              data-testid="wb-player-safe-top"
              style={{ height: String(Math.round(safeArea.top * 1000) / 10) + "%" }}
            />
            <div
              className="wb-player__safe-area"
              data-edge="bottom"
              data-testid="wb-player-safe-bottom"
              style={{ height: String(Math.round(safeArea.bottom * 1000) / 10) + "%" }}
            />
          </>
        ) : null}
        {media.activePath && !mediaError && activeLine ? (
          <div className="wb-player__subtitle" data-testid="wb-video-subtitle-overlay">
            <span>{activeLine}</span>
          </div>
        ) : null}
        {!media.activePath ? (
          <div className="wb-player__overlay" data-testid="wb-player-empty">
            <span className="wb-player__overlay-title">{t("player.empty.title")}</span>
            <span className="wb-player__overlay-hint">{t("player.empty.hint")}</span>
          </div>
        ) : null}
        {mediaError ? (
          <div className="wb-player__overlay" data-tone="danger" data-testid="wb-player-error">
            <span className="wb-player__overlay-title">{t("player.error.title")}</span>
            <span className="wb-player__overlay-hint">{t("player.error.hint", { reason: mediaError })}</span>
            <button type="button" className="wb-button wb-button--secondary" data-testid="wb-player-reload" onClick={reloadMedia}>
              {t("player.error.retry")}
            </button>
          </div>
        ) : null}
      </div>

      {/* 片段区间单独占一行：它比别的徽标长得多，挤在标题栏里会把右边的动作挤到下一行。 */}
      {segmentRange && segmentRange.endMs > segmentRange.startMs ? (
        <div className="wb-player__segment-row">
          <span className="wb-player__segment" data-testid="wb-player-segment-badge">
            {t("player.segment.range", {
              start: formatPlayerTimecode(segmentRange.startMs),
              end: formatPlayerTimecode(segmentRange.endMs),
            })}
          </span>
        </div>
      ) : null}

      <div className="wb-player__transport">
        <button
          type="button"
          className="wb-icon-btn wb-player__transport-btn"
          data-testid="wb-player-play"
          title={playing ? t("player.pause") : t("player.play")}
          aria-label={playing ? t("player.pause") : t("player.play")}
          onClick={togglePlay}
        >
          {playing ? <Pause size={14} /> : <Play size={14} />}
        </button>
       <button
         type="button"
          className="wb-icon-btn wb-player__transport-btn wb-player__transport-btn--skip"
         data-testid="wb-player-back"
         title={t("player.back5")}
         aria-label={t("player.back5")}
          onClick={() => stepBy(-SKIP_MS)}
       >
         <RotateCcw size={14} />
          <span className="wb-player__skip-label tnum">{"-" + SKIP_SECONDS + "s"}</span>
       </button>
       <button
         type="button"
          className="wb-icon-btn wb-player__transport-btn wb-player__transport-btn--skip"
         data-testid="wb-player-forward"
         title={t("player.forward5")}
         aria-label={t("player.forward5")}
          onClick={() => stepBy(SKIP_MS)}
       >
         <RotateCw size={14} />
          <span className="wb-player__skip-label tnum">{"+" + SKIP_SECONDS + "s"}</span>
       </button>
        <span className="wb-player__time tnum" data-testid="wb-player-time" aria-label={t("player.time.label")}>
          {formatPlayerTimecode(currentMs)} / {totalMs > 0 ? formatPlayerTimecode(totalMs) : t("player.duration.unknown")}
        </span>
        <span className="wb-player__transport-spacer" aria-hidden="true" />
        {segmentRange && segmentRange.endMs > segmentRange.startMs ? (
          <button
            type="button"
            className="wb-button wb-button--secondary wb-player__preview"
            data-testid="wb-player-preview-segment"
            onClick={previewSegment}
            title={t("player.preview.segmentAria", {
              start: formatPlayerTimecode(segmentRange.startMs),
              end: formatPlayerTimecode(segmentRange.endMs),
            })}
          >
            {/* 「试看片段」是播放动作，不是 AI 生成：魔法棒图标会把它读成「一键智能处理」。 */}
            <Play size={12} /> {t("player.preview.segment")}
          </button>
        ) : null}
        {/* 静音键放在倍速之后，并与之绑成一组：两个控件一起换行，不会一个留在上一行、一个掉到下一行。 */}
        <span className="wb-player__transport-end">
          <Select
            value={String(rate)}
            onValueChange={(value) => {
              const next = clampPlaybackRate(Number(value));
              setRate(next);
              if (videoRef.current) videoRef.current.playbackRate = next;
            }}
            options={PLAYBACK_RATES.map((value) => ({ value: String(value), label: t("player.rate.option", { rate: value }) }))}
            ariaLabel={t("player.rate.label")}
            triggerTestId="wb-player-rate"
            className="wb-player__rate"
          />
          <button
            type="button"
            className="wb-icon-btn wb-player__transport-btn"
            data-testid="wb-player-mute"
            title={muted ? t("player.mute.off") : t("player.mute.on")}
            aria-label={muted ? t("player.mute.off") : t("player.mute.on")}
            onClick={() => setMuted((value) => !value)}
          >
            {muted ? <VolumeX size={14} /> : <Volume2 size={14} />}
          </button>
        </span>
      </div>

      {/* 进度条独占一整行：原来它和「试看片段」抢同一条 flex 行，窄窗下被压成一小截。 */}
      <div className="wb-player__seek-row">
        <div
          ref={seekRef}
          className="wb-player__seek"
          data-testid="wb-player-seek"
          data-dragging={dragging ? "true" : undefined}
          role="slider"
          tabIndex={0}
          aria-label={t("player.seek.label")}
          aria-valuemin={0}
          aria-valuemax={totalMs}
          aria-valuenow={Math.round(currentMs)}
          onPointerDown={onSeekPointerDown}
          onPointerMove={onSeekPointerMove}
          onPointerUp={onSeekPointerUp}
          onPointerCancel={onSeekPointerUp}
          onKeyDown={onSeekKeyDown}
        >
          <div className="wb-player__seek-track">
            <div className="wb-player__seek-fill" style={{ width: progressPercent + "%" }} />
          </div>
          {multiRanges && multiRanges.length > 0 && totalMs > 0
            ? multiRanges.map((item, index) => {
                const left = (Math.max(0, item.startMs) / totalMs) * 100;
                const width = Math.max(0, ((Math.min(totalMs, item.endMs) - Math.max(0, item.startMs)) / totalMs) * 100);
                return (
                  <div
                    key={"range-" + String(index)}
                    className="wb-player__seek-range"
                    data-testid="wb-player-seek-range"
                    data-active={index === liveIndex ? "true" : "false"}
                    style={{ left: left + "%", width: width + "%" }}
                  />
                );
              })
            : segmentRange && rangeWidth > 0 ? (
              <div
                className="wb-player__seek-range"
                data-testid="wb-player-seek-range"
                style={{ left: rangeLeft + "%", width: rangeWidth + "%" }}
              />
            ) : null}
          <div className="wb-player__seek-thumb" style={{ left: progressPercent + "%" }} />
        </div>
      </div>
    </div>
  );
}
