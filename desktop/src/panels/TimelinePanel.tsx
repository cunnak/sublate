/**
 * TimelinePanel.tsx —— 专业单轨时间轴（M5-2 升级版）。
 * ---------------------------------------------------------------------------
 * M4 交付的是"一条真能拖的播放头带 + 右键菜单"。M5 把它升级成专业时间轴：
 *
 *   1. 顶部 4px 缓存状态色条：灰未缓存 / 琥珀计算中 / 绿就绪 / 红失败，
 *      状态来自 media.proxy.status（RPC + 事件）与 audio.peaks 波形腿；
 *   2. Minimap 全览导航条：拖动滑块平移、拉两端把手缩放可视区间；
 *   3. 主画布按 devicePixelRatio 重算物理像素缓冲（刻度尺 / 波形 / 入出点高亮 /
 *      播放头全部画在 canvas 上，颜色一律 getComputedStyle 读语义变量）；
 *   4. 键鼠：Alt+滚轮指针锚定无极缩放、Ctrl+滚轮横向平移、Shift+Z 适配全片、
 *      J/K/L 穿梭、I/O 出入点、S/N 磁吸；
 *   5. 左上角时间码点击直输（HH:MM:SS:FF / MM:SS.mmm / 毫秒），回车跳转 Esc 取消。
 *
 * 视口数学全在 src/timeline/viewport-math.ts 的纯函数里，本文件只做接线与绘制。
 *
 * 硬约束：本面板是生产层（.wb-pro-surface），禁止 backdrop-filter；颜色零硬编码。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import type { JsonObject, MediaProxyStatus } from "../../shared/ipc-contract";
import { t, useLocale, type I18nKey } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { Icon } from "../components/ui/Icon";
import { ContextMenu } from "../components/ui/ContextMenu";
import { ScrubbyNumberInput } from "../components/ui/ScrubbyNumberInput";
import { useKeymap } from "../keymap/store";
import { recordClipSliceCommand, recordTimelineRangeCommand } from "../history/store";
import type { TimelineRangeSnapshot } from "../history/range-command";
import type { ClipCandidateState, ClipSliceSnapshot } from "../history/clip-command";
import { callRpc, callRawRpc, hasDesktopBridge } from "../system/rpc";
import { readActiveProjectId, useActiveProject } from "../workspace/active-project";
import { publishClipDraft } from "../recovery/draft-registry";
import {
  consumeRecoveryTimelineState,
  isRecoveryTimelineForProject,
  readRecoveryTimelineState,
  type TimelineRecoveryState,
} from "../recovery/auto-save";
import {
  buildCacheSegments,
  proxyProgressPercent,
  resolveCacheBarState,
  type CacheBarState,
  type WaveformState,
} from "../timeline/cache-bar";
import { registerTimelineCommandHandler } from "../timeline/command-bus";
import {
  DEFAULT_FPS,
  fitAll,
  formatClock,
  formatTimecode,
  nextShuttleRate,
  panViewport,
  parseTimecode,
  refitOnWidthChange,
  secondsPerPixelLimits,
  stepFrame,
  timeToX,
  xToTime,
  zoomAroundAnchor,
  type ShuttleRate,
  type TimelineViewport,
  type ViewportBounds,
} from "../timeline/viewport-math";
import {
  MIN_RANGE_MS,
  isInsideRange,
  moveRangeEdge,
  removeRangeAt,
  splitRangeAt,
  type ClipRange,
  type DroppedRange,
} from "../timeline/multi-range";
import { buildTimelineMenu, snapToNearestBoundary } from "./timeline-menu";
import { useMenuFeedback } from "./use-menu-feedback";
import { Magnet, Maximize2, Scissors, X } from "lucide-react";

/** 主画布 CSS 高度（px）：刻度尺 18 + 波形 44 + 入出点带 24 + 余量。 */
const STAGE_HEIGHT = 96;
/** 刻度尺高度。 */
const RULER_HEIGHT = 18;
/** 波形绘制区上边界。 */
const WAVE_TOP = 24;
/** 波形绘制区高度。 */
const WAVE_HEIGHT = 44;
/** 入出点高亮带的上边界与高度。 */
const RANGE_TOP = WAVE_TOP + WAVE_HEIGHT + 4;
const RANGE_HEIGHT = 14;
/** 刻度线最小间距（px），小于它就换更粗的一档。 */
const MIN_TICK_PIXELS = 68;
/** Alt+滚轮的缩放灵敏度（指数曲线，滚一格约 14%）。 */
const ZOOM_WHEEL_SENSITIVITY = 0.0016;
/** 磁吸吸附半径（px）。 */
const SNAP_PIXELS = 8;
/** 时间码直输态的缺省提示。 */
const TIMECODE_PLACEHOLDER_KEY: I18nKey = "timeline.timecode.placeholder";

/** 缓存四态的文案键：动态拼接字符串过不了 I18nKey 的编译期校验，这里显式列表。 */
const CACHE_LABEL_KEYS: Record<CacheBarState, I18nKey> = {
  none: "timeline.cache.state.none",
  building: "timeline.cache.state.building",
  ready: "timeline.cache.state.ready",
  error: "timeline.cache.state.error",
};

/** 刻度尺候选步长（秒）：从帧级到小时级。 */
const TICK_STEPS: number[] = [
  1 / DEFAULT_FPS,
  2 / DEFAULT_FPS,
  5 / DEFAULT_FPS,
  10 / DEFAULT_FPS,
  0.5,
  1,
  2,
  5,
  10,
  15,
  30,
  60,
  120,
  300,
  600,
  900,
  1800,
  3600,
];

export interface TimelinePanelProps {
  /** 该项目的句边界（秒），用于"吸附当前句边界"与磁吸。 */
  boundaries?: number[];
  /**
   * 多段保留子段（长录播 Batch 5）。**缺省时本面板行为与改动前逐字一致**：
   * 不画子段带、不出把手、不出切开 / 删除按钮。
   */
  ranges?: readonly ClipRange[];
  /** 已被去水剔除的水段：画成低透明度灰斜纹，悬停给剔除理由。 */
  droppedRanges?: readonly DroppedRange[];
  /** 当前激活子段下标（缺省 0）。 */
  activeRangeIndex?: number;
  /** 点中某个子段：交给上层切换激活段并跳播。 */
  onSelectRange?: (index: number, startMs: number) => void;
  /** 拖把手 / 切开 / 删除产出的新 ranges：交给上层落 clip.update 并进撤销栈。 */
  onRangesChange?: (next: ClipRange[]) => void;
}

/** 刻度尺文案：小时级带小时，否则 mm:ss。 */
function rulerLabel(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const secs = total % 60;
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  const pad = (value: number, width: number): string => String(value).padStart(width, "0");
  if (hours > 0) return pad(hours, 2) + ":" + pad(minutes, 2) + ":" + pad(secs, 2);
  return pad(minutes, 2) + ":" + pad(secs, 2);
}

/** 读语义 Token（canvas 必须走 computed style，见 AGENTS §7.1 第 2 条）。 */
function readToken(styles: CSSStyleDeclaration, name: string): string {
  return styles.getPropertyValue(name).trim();
}

interface DragState {
  mode: "playhead" | "minimap-move" | "minimap-start" | "minimap-end";
  originX: number;
  originViewport: TimelineViewport;
}

interface ClipCandidatesPayload {
  candidates?: unknown;
  source_path?: unknown;
  project?: { missing?: unknown };
}

/** 把后端 candidate 行收敛成 UI 快照字段；坏行直接丢弃，不让一个脏值毁掉整条轨道。 */
function asCandidateState(value: unknown): ClipCandidateState | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const id = String(row.id ?? "");
  if (!id) return null;
  const startMs = Number(row.start_ms);
  const endMs = Number(row.end_ms);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  return {
    id,
    startMs: Math.max(0, Math.round(startMs)),
    endMs: Math.max(0, Math.round(endMs)),
    title: String(row.title ?? ""),
    kind: String(row.kind ?? "highlight"),
    status: String(row.status ?? "draft"),
  };
}

/** 播放头所在候选：末点归右侧候选，和编辑器的半开区间语义一致。 */
function candidateAtTime(candidates: readonly ClipCandidateState[], timeMs: number): ClipCandidateState | null {
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    const next = candidates[index + 1];
    if (!next && timeMs >= candidate.startMs && timeMs <= candidate.endMs) return candidate;
    if (timeMs >= candidate.startMs && timeMs < candidate.endMs) return candidate;
  }
  return null;
}

function candidateIdOf(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  const row = raw as { candidate?: { id?: unknown } };
  return String(row.candidate?.id ?? "");
}

function candidateJobIdOf(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  const row = raw as { job?: { id?: unknown } };
  return String(row.job?.id ?? "");
}

export function TimelinePanel({
  boundaries = [],
  ranges,
  droppedRanges,
  activeRangeIndex = 0,
  onSelectRange,
  onRangesChange,
}: TimelinePanelProps): ReactNode {
  const { project } = useActiveProject();
  const keymap = useKeymap();
  const feedback = useMenuFeedback();

  const projectId = project?.id ?? "";
  const duration = project?.durationSec && project.durationSec > 0 ? project.durationSec : 0;
  const fps = DEFAULT_FPS;

  const [playhead, setPlayhead] = useState<number>(0);
  const [inPoint, setInPoint] = useState<number | null>(null);
  const rangeStateProjectRef = useRef<string>(projectId);
  const [outPoint, setOutPoint] = useState<number | null>(null);
  const [candidates, setCandidates] = useState<ClipCandidateState[]>([]);
  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(null);
  const [candidateSourcePath, setCandidateSourcePath] = useState<string>("");
  const [lastExportJobId, setLastExportJobId] = useState<string>("");
  const [viewport, setViewport] = useState<TimelineViewport>({ start: 0, secondsPerPixel: 0.05 });
  const [snapEnabled, setSnapEnabled] = useState<boolean>(true);
  const [shuttle, setShuttle] = useState<ShuttleRate>(0);
  const [stageWidth, setStageWidth] = useState<number>(0);
  const [dpr, setDpr] = useState<number>(() =>
    typeof window === "undefined" ? 1 : window.devicePixelRatio || 1,
  );
  const [skinTick, setSkinTick] = useState<number>(0);
  const [proxy, setProxy] = useState<MediaProxyStatus | null>(null);
  const [waveform, setWaveform] = useState<WaveformState>("none");
  const [waveformError, setWaveformError] = useState<string>("");
  const [peaks, setPeaks] = useState<number[]>([]);
  const [editingTimecode, setEditingTimecode] = useState<boolean>(false);
  const [timecodeDraft, setTimecodeDraft] = useState<string>("");
  /** 拖把手期间的本地草稿；松手才交给上层落库，避免每一帧都发 RPC。 */
  const [draftRanges, setDraftRanges] = useState<ClipRange[] | null>(null);
  const draftRangesRef = useRef<ClipRange[] | null>(null);
  const rangeDragRef = useRef<{ index: number; edge: "start" | "end" } | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const minimapRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const playheadRef = useRef<number>(0);
  const fittedKeyRef = useRef<string>("");
  /** 上一次 effect 看到的画布宽度：用来判断「宽度变了」并拿旧 bounds 判 full-fit。 */
  const prevStageWidthRef = useRef<number>(0);

  playheadRef.current = playhead;

  const bounds = useMemo<ViewportBounds>(
    () => ({ duration, width: Math.max(1, stageWidth), fps }),
    [duration, stageWidth, fps],
  );
  const boundsRef = useRef<ViewportBounds>(bounds);
  boundsRef.current = bounds;

  /* ------------------------------------------------- 多段子段（Batch 5 接线） */

  const rangesKey = useMemo(
    () => (ranges ?? []).map((item) => String(item.startMs) + "-" + String(item.endMs)).join(","),
    [ranges],
  );
  /** 上层换了 ranges（落库回来 / 换了候选）就丢掉本地草稿，否则会把旧拖拽结果盖回去。 */
  useEffect(() => {
    setDraftRanges(null);
    draftRangesRef.current = null;
    rangeDragRef.current = null;
  }, [rangesKey]);

  const shownRanges = useMemo<ClipRange[]>(
    () => draftRanges ?? (ranges ? ranges.map((item) => ({ ...item })) : []),
    [draftRanges, ranges],
  );
  const shownDropped = useMemo<DroppedRange[]>(
    () => (droppedRanges ? droppedRanges.map((item) => ({ ...item })) : []),
    [droppedRanges],
  );
  const activeIndex = shownRanges.length > 0
    ? Math.max(0, Math.min(shownRanges.length - 1, activeRangeIndex))
    : 0;
  const activeRange = shownRanges.length > 0 ? shownRanges[activeIndex] : null;
  const playheadMs = Math.round(playhead * 1000);
  const canSplitRange = isInsideRange(activeRange, playheadMs, MIN_RANGE_MS);
  const canDeleteRange = shownRanges.length > 1;
  const rangeEditing = Boolean(ranges && ranges.length > 0 && onRangesChange);

  /* ------------------------------------------------- 主画布尺寸与 DPR 重算 */

  useEffect(() => {
    const node = stageRef.current;
    if (!node || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) setStageWidth(Math.max(0, Math.round(entry.contentRect.width)));
    });
    observer.observe(node);
    setStageWidth(Math.max(0, Math.round(node.clientWidth)));
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    let media: MediaQueryList | null = null;
    const listen = (): void => {
      const value = window.devicePixelRatio || 1;
      setDpr(value);
      media?.removeEventListener("change", listen);
      media = window.matchMedia("(resolution: " + value + "dppx)");
      media.addEventListener("change", listen);
    };
    listen();
    return () => media?.removeEventListener("change", listen);
  }, []);

  // 皮肤切换后 canvas 必须重绘（颜色来自 computed style，不会自己更新）。
  useEffect(() => {
    if (typeof MutationObserver === "undefined") return undefined;
    const observer = new MutationObserver(() => setSkinTick((value) => value + 1));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-skin"] });
    return () => observer.disconnect();
  }, []);

  /* ----------------------------------------------------------- 视口初始化 */

  useEffect(() => {
    if (stageWidth <= 0) return;
    const key = projectId + ":" + String(Math.round(duration * 1000));
    if (fittedKeyRef.current !== key) {
      fittedKeyRef.current = key;
      prevStageWidthRef.current = stageWidth;
      setViewport(fitAll(duration, stageWidth, fps));
      return;
    }
    const previousWidth = prevStageWidthRef.current;
    prevStageWidthRef.current = stageWidth;
    // 画布宽度变了（窗口缩放 / 右栏折叠）：变化前若是 100% 满屏贴合就必须重新贴合。
    // 只 clampViewport 是不够的 —— 宽度变窄时 max 变大，旧 spp 落在 [min,max] 内部原样放行，
    // 时间轴会被锁在 119% / 136% 并凭空多出横向滚动。
    setViewport((current) =>
      refitOnWidthChange(current, { duration, width: Math.max(1, previousWidth || stageWidth), fps }, bounds),
    );
  }, [bounds, duration, fps, projectId, stageWidth]);

  /* --------------------------------------------------------- 切片候选（后端真模型） */

  // 切片台的数据源只有一个：clip.candidates 返回的 wb_candidate 行。前端不维护
  // 第二份候选数据库，也不在本地生成 id；分割/删除/导出的唯一写入口是 clip.* RPC。
  const readCandidates = useCallback(async (): Promise<ClipCandidateState[]> => {
    if (!projectId || !hasDesktopBridge()) {
      setCandidates([]);
      setSelectedCandidateId(null);
      setCandidateSourcePath("");
      publishClipDraft(projectId, 0);
      return [];
    }
    try {
      const raw = await callRawRpc("clip.candidates", { id: projectId });
      const payload = (raw ?? {}) as ClipCandidatesPayload;
      const list = Array.isArray(payload.candidates)
        ? payload.candidates.map(asCandidateState).filter((item): item is ClipCandidateState => item !== null)
        : [];
      const missing = Array.isArray(payload.project?.missing)
        ? payload.project.missing.filter((value): value is string => typeof value === "string")
        : [];
      const rawSourcePath = typeof payload.source_path === "string" ? payload.source_path : "";
      setCandidates(list);
      // 源文件已被用户从磁盘删掉时（missing 里出现 source_path），导出菜单同样必须禁用，
      // 否则点下去只会换来一次 NOT_FOUND。
      setCandidateSourcePath(rawSourcePath && !missing.includes(rawSourcePath) ? rawSourcePath : "");
      setSelectedCandidateId((current) => {
        if (current && list.some((candidate) => candidate.id === current)) return current;
        return list[0] ? list[0].id : null;
      });
      publishClipDraft(projectId, list.length);
      return list;
    } catch {
      setCandidates([]);
      setSelectedCandidateId(null);
      setCandidateSourcePath("");
      publishClipDraft(projectId, 0);
      return [];
    }
  }, [projectId]);

  useEffect(() => {
    void readCandidates();
  }, [readCandidates]);

  useEffect(() => {
    const onSelect = (event: Event): void => {
      const id = (event as CustomEvent<{ candidateId?: string }>).detail?.candidateId;
      if (id) setSelectedCandidateId(id);
    };
    window.addEventListener("wb:clip-select", onSelect);
    return () => window.removeEventListener("wb:clip-select", onSelect);
  }, []);

  useEffect(() => {
    const selected = candidates.find((candidate) => candidate.id === selectedCandidateId);
    if (!selected) return;
    setInPoint(selected.startMs / 1000);
    setOutPoint(selected.endMs / 1000);
    setPlayhead(Math.min(selected.startMs / 1000, Math.max(0, duration - 1 / DEFAULT_FPS)));
  }, [candidates, selectedCandidateId, duration]);

  useEffect(() => {
    const bridge = window.wbDesktop;
    const off = bridge?.onEvent
      ? bridge.onEvent((event) => {
          if (event.name !== "clip.updated") return;
          const payload = event.payload as { project_id?: unknown } | null;
          if (payload && typeof payload.project_id === "string" && payload.project_id !== projectId) return;
          void readCandidates();
        })
      : null;
    return () => {
      if (typeof off === "function") off();
    };
  }, [projectId, readCandidates]);

  /* --------------------------------------------------------- 代理与波形数据 */

  useEffect(() => {
    setProxy(null);
    if (!projectId || !hasDesktopBridge()) return undefined;
    let alive = true;
    void callRpc("media.proxy.status", { project_id: projectId })
      .then((status) => {
        if (alive) setProxy(status);
      })
      .catch(() => {
        if (alive) setProxy(null);
      });
    const bridge = window.wbDesktop;
    const off = bridge?.onEvent
      ? bridge.onEvent((event) => {
          if (event.name !== "media.proxy.status") return;
          const payload = event.payload as MediaProxyStatus;
          if (!payload || payload.project_id !== projectId) return;
          setProxy(payload);
        })
      : null;
    return () => {
      alive = false;
      if (typeof off === "function") off();
    };
  }, [projectId]);

  const peaksRequestRef = useRef(0);

  /** 波形加载/重试共用一条腿：错误原因必须原样保留，界面不再只显示「生成失败」。 */
  const loadPeaks = useCallback(
    (refresh: boolean): void => {
      setWaveformError("");
      if (!projectId || !hasDesktopBridge()) {
        setPeaks([]);
        setWaveform("none");
        return;
      }
      peaksRequestRef.current += 1;
      const requestId = peaksRequestRef.current;
      setWaveform("building");
      void callRawRpc("audio.peaks", { project_id: projectId, refresh })
        .then((raw) => {
          if (peaksRequestRef.current !== requestId) return;
          const data = (raw ?? {}) as { peaks?: unknown; error?: unknown };
          const list = Array.isArray(data.peaks)
            ? data.peaks.filter((value): value is number => typeof value === "number")
            : [];
          if (typeof data.error === "string" && data.error) {
            setPeaks([]);
            setWaveform("error");
            setWaveformError(data.error);
            return;
          }
          if (!list.length) {
            setPeaks([]);
            setWaveform("none");
            return;
          }
          setPeaks(list);
          setWaveform("ready");
        })
        .catch((caught: unknown) => {
          if (peaksRequestRef.current !== requestId) return;
          setPeaks([]);
          setWaveform("error");
          setWaveformError(resolveUnknownError(caught));
        });
    },
    [projectId],
  );

  useEffect(() => {
    setPeaks([]);
    setWaveformError("");
    loadPeaks(false);
    return () => {
      peaksRequestRef.current += 1;
    };
  }, [loadPeaks]);

  const retryWaveform = useCallback((): void => {
    setPeaks([]);
    loadPeaks(true);
  }, [loadPeaks]);

  /* ------------------------------------------------------------- 播放头跟随 */

  useEffect(() => {
    setViewport((current) => {
      const span = current.secondsPerPixel * Math.max(1, bounds.width);
      if (playhead >= current.start && playhead <= current.start + span) return current;
      // panViewport 的入参是**像素**：先把"目标左边界"换成像素位移再交给纯函数。
      const deltaSeconds = playhead - current.start - span * 0.35;
      return panViewport(current, deltaSeconds / current.secondsPerPixel, bounds);
    });
  }, [playhead, bounds]);

  /* --------------------------------------------------------------- 穿梭时钟 */

  useEffect(() => {
    if (shuttle === 0) return undefined;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number): void => {
      const delta = (now - last) / 1000;
      last = now;
      const next = playheadRef.current + delta * shuttle;
      if (next <= 0) {
        setPlayhead(0);
        setShuttle(0);
        return;
      }
      if (duration > 0 && next >= duration) {
        setPlayhead(duration);
        setShuttle(0);
        return;
      }
      setPlayhead(next);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [duration, shuttle]);

  /* --------------------------------------------------------------- 交互动作 */

  // 吸附目标 = 句边界（上游传入）+ 已设的入/出点。M5 还没有片段模型，
  // 但没有目标的"磁吸开关"等于假开关——这里至少让 I/O 成为真实吸附锚点。
  const snapTargets = useMemo(() => {
    const list = boundaries.slice();
    if (inPoint !== null) list.push(inPoint);
    if (outPoint !== null) list.push(outPoint);
    return list;
  }, [boundaries, inPoint, outPoint]);

  const snapTime = useCallback(
    (time: number): number => {
      if (!snapEnabled || snapTargets.length === 0) return time;
      const snappedMs = snapToNearestBoundary(
        time * 1000,
        snapTargets.map((value) => value * 1000),
      );
      const snapped = snappedMs / 1000;
      const pixelGap = Math.abs(snapped - time) / Math.max(1e-9, viewport.secondsPerPixel);
      return pixelGap <= SNAP_PIXELS ? snapped : time;
    },
    [snapEnabled, snapTargets, viewport.secondsPerPixel],
  );

  const clampTime = useCallback(
    (time: number): number => {
      if (duration <= 0) return Math.max(0, time);
      return Math.max(0, Math.min(duration, time));
    },
    [duration],
  );

  /** 用户主动定位播放头：广播给视频播放器（点击 / 拖拽 / 键盘步进 / 时间码直输）。 */
  const broadcastSeek = useCallback(
    (seconds: number): void => {
      if (!projectId || typeof window === "undefined") return;
      window.dispatchEvent(new CustomEvent("wb:timeline-seek", { detail: { projectId, timeSec: seconds } }));
    },
    [projectId],
  );

  // 播放器播放时反向驱动播放头；拖拽时间轴期间的 player-time 不抢控制权。
  useEffect(() => {
    const onPlayerTime = (event: Event): void => {
      const detail = (event as CustomEvent<{ projectId?: string; timeSec?: number }>).detail;
      if (!detail || detail.projectId !== projectId) return;
      if (typeof detail.timeSec !== "number" || !Number.isFinite(detail.timeSec)) return;
      if (dragRef.current?.mode === "playhead") return;
      setPlayhead(clampTime(detail.timeSec));
    };
    window.addEventListener("wb:player-time", onPlayerTime);
    return () => window.removeEventListener("wb:player-time", onPlayerTime);
  }, [projectId, clampTime]);

  /** 恢复快照里的三个时间值：先解析，再按当前片长 clamp 后写回。 */
  const applyRecoveryTimeline = useCallback(
    (timeline: TimelineRecoveryState): void => {
      if (timeline.playheadSec !== null) setPlayhead(clampTime(timeline.playheadSec));
      setInPoint(timeline.inPointSec === null ? null : clampTime(timeline.inPointSec));
      setOutPoint(timeline.outPointSec === null ? null : clampTime(timeline.outPointSec));
    },
    [clampTime],
  );

  useEffect(() => {
    rangeStateProjectRef.current = "";
    setInPoint(null);
    setOutPoint(null);
    const expectedPid = projectId || readActiveProjectId();
    const pending = expectedPid ? consumeRecoveryTimelineState(expectedPid) : null;
    if (pending && isRecoveryTimelineForProject(pending.projectId, expectedPid)) {
      rangeStateProjectRef.current = expectedPid;
      applyRecoveryTimeline(pending);
    }
    const onRestored = (event: Event): void => {
      const detail = (event as CustomEvent<{
        snapshot?: JsonObject;
        timeline?: TimelineRecoveryState;
        projectId?: string;
      }>).detail;
      const eventPid = String(
        detail?.projectId ??
          (typeof detail?.snapshot?.project_id === "string" ? detail.snapshot.project_id : ""),
      ).trim();
      if (!eventPid || !isRecoveryTimelineForProject(eventPid, projectId)) return;
      if (!isRecoveryTimelineForProject(eventPid, readActiveProjectId() || projectId)) return;
      rangeStateProjectRef.current = eventPid;
      consumeRecoveryTimelineState(expectedPid || undefined);
      const timeline = detail?.timeline ?? readRecoveryTimelineState(detail?.snapshot);
      applyRecoveryTimeline(timeline);
    };
    window.addEventListener("wb:recovery:restored", onRestored);
    return () => window.removeEventListener("wb:recovery:restored", onRestored);
  }, [applyRecoveryTimeline, projectId]);

  const seekToClientX = useCallback(
    (clientX: number): void => {
      const node = stageRef.current;
      if (!node) return;
      const rect = node.getBoundingClientRect();
      const offset = Math.max(0, Math.min(rect.width, clientX - rect.left));
      const next = clampTime(snapTime(xToTime(viewport, offset)));
      setPlayhead(next);
      broadcastSeek(next);
    },
    [broadcastSeek, clampTime, snapTime, viewport],
  );

  const zoomBy = useCallback((factor: number, anchorX?: number): void => {
    setViewport((current) => {
      const box = boundsRef.current;
      const width = Math.max(1, box.width);
      const anchor = typeof anchorX === "number" ? Math.max(0, Math.min(width, anchorX)) : width / 2;
      return zoomAroundAnchor(current, anchor, width, factor, box);
    });
  }, []);

  const fitToAll = useCallback((): void => {
    const box = boundsRef.current;
    setViewport(fitAll(box.duration, Math.max(1, box.width), box.fps));
  }, []);

  const applyZoomMultiplier = useCallback((target: number): void => {
    const box = boundsRef.current;
    const limits = secondsPerPixelLimits(box);
    const nextSecondsPerPixel = limits.max / Math.max(0.01, target);
    setViewport((current) =>
      zoomAroundAnchor(
        current,
        Math.max(1, box.width) / 2,
        Math.max(1, box.width),
        current.secondsPerPixel / Math.max(1e-9, nextSecondsPerPixel),
        box,
      ),
    );
  }, []);

  const toggleSnap = useCallback((): void => setSnapEnabled((value) => !value), []);

  const applyTimelineRange = useCallback((range: TimelineRangeSnapshot): void => {
    rangeStateProjectRef.current = projectId;
    setInPoint(range.inPoint);
    setOutPoint(range.outPoint);
  }, [projectId]);

  useEffect(() => {
    if (inPoint === null || outPoint === null) return;
    if (rangeStateProjectRef.current !== projectId) return;
    if (!projectId) return;
    window.dispatchEvent(new CustomEvent("wb:timeline-range", {
      detail: {
        projectId,
        startMs: Math.round(inPoint * 1000),
        endMs: Math.round(outPoint * 1000),
      },
    }));
  }, [inPoint, outPoint, projectId]);

  useEffect(() => {
    const onClipRange = (event: Event): void => {
      const detail = (event as CustomEvent<{
        projectId?: string;
        startMs?: number | null;
        endMs?: number | null;
      }>).detail;
      if (!detail) return;
      if (detail.projectId !== undefined && detail.projectId !== projectId) return;
      if (detail.startMs === null || detail.endMs === null) {
        rangeStateProjectRef.current = projectId;
        setInPoint(null);
        setOutPoint(null);
        return;
      }
      if (!Number.isFinite(detail.startMs) || !Number.isFinite(detail.endMs)) return;
      rangeStateProjectRef.current = projectId;
      const startSec = Math.max(0, Number(detail.startMs) / 1000);
      setInPoint(startSec);
      setOutPoint(Math.max(0, Number(detail.endMs) / 1000));
      // 调整入出点时画面跟到入点：播放器监听 wb:timeline-seek，80ms 内重复会被忽略。
      broadcastSeek(startSec);
    };
    window.addEventListener("wb:clip-range", onClipRange);
    return () => window.removeEventListener("wb:clip-range", onClipRange);
  }, [broadcastSeek, projectId]);

  const recordTimelineRange = useCallback(
    (after: TimelineRangeSnapshot, label: string, summary?: string): void => {
      const before: TimelineRangeSnapshot = { inPoint, outPoint };
      if (before.inPoint === after.inPoint && before.outPoint === after.outPoint) return;
      applyTimelineRange(after);
      recordTimelineRangeCommand({
        before,
        after,
        label,
        summary,
        projectId,
        apply: applyTimelineRange,
      });
    },
    [applyTimelineRange, inPoint, outPoint, projectId],
  );

  const setIn = useCallback((): void => {
    const value = playheadRef.current;
    recordTimelineRange(
      { inPoint: value, outPoint },
      t("menu.timeline.setIn"),
      formatClock(inPoint) + " → " + formatClock(value),
    );
  }, [inPoint, outPoint, recordTimelineRange]);

  const setOut = useCallback((): void => {
    const value = playheadRef.current;
    recordTimelineRange(
      { inPoint, outPoint: value },
      t("menu.timeline.setOut"),
      formatClock(outPoint) + " → " + formatClock(value),
    );
  }, [inPoint, outPoint, recordTimelineRange]);

  const clearRange = useCallback((): void => {
    recordTimelineRange(
      { inPoint: null, outPoint: null },
      t("menu.timeline.setIn") + " / " + t("menu.timeline.setOut"),
      formatClock(inPoint) + " / " + formatClock(outPoint) + " → --:--.--- / --:--.---",
    );
  }, [inPoint, outPoint, recordTimelineRange]);

  /* --------------------------------------------------------- 片段调整历史 */

  const snapshotCandidates = useCallback(
    (list: readonly ClipCandidateState[] = candidates, selected: string | null = selectedCandidateId): ClipSliceSnapshot => ({
      projectId,
      candidates: list.map((candidate) => ({ ...candidate })),
      selectedCandidateId: selected,
    }),
    [candidates, projectId, selectedCandidateId],
  );

  const applyClipSlice = useCallback((snapshot: ClipSliceSnapshot): void => {
    setCandidates(snapshot.candidates.map((candidate) => ({ ...candidate })));
    setSelectedCandidateId(snapshot.selectedCandidateId);
  }, []);

  const sameClipSlice = (before: ClipSliceSnapshot, after: ClipSliceSnapshot): boolean => {
    if (before.selectedCandidateId !== after.selectedCandidateId) return false;
    if (before.candidates.length !== after.candidates.length) return false;
    return before.candidates.every((candidate, index) => {
      const other = after.candidates[index];
      return (
        other !== undefined &&
        candidate.id === other.id &&
        candidate.startMs === other.startMs &&
        candidate.endMs === other.endMs &&
        candidate.title === other.title &&
        candidate.kind === other.kind &&
        candidate.status === other.status
      );
    });
  };

  const recordClipSlice = useCallback(
    (
      before: ClipSliceSnapshot,
      after: ClipSliceSnapshot,
      label: string,
      summary?: string,
      handlers?: {
        undo?: () => void | Promise<void>;
        redo?: () => void | Promise<void>;
      },
    ): void => {
      if (sameClipSlice(before, after)) return;
      applyClipSlice(after);
      recordClipSliceCommand({
        before,
        after,
        label,
        summary,
        apply: applyClipSlice,
        undo: handlers?.undo,
        redo: handlers?.redo,
      });
    },
    [applyClipSlice],
  );

  const splitAtPlayhead = useCallback((): void => {
    const timeMs = Math.round(playheadRef.current * 1000);
    const target = candidateAtTime(candidates, timeMs);
    if (!projectId || !target) {
      feedback.reportText(t("timeline.clip.none"), "danger");
      return;
    }
    if (timeMs - target.startMs < 400 || target.endMs - timeMs < 400) {
      feedback.reportText(t("timeline.clip.none"), "danger");
      return;
    }
    const before = snapshotCandidates();
    void (async () => {
      try {
        await callRawRpc("clip.update", { id: target.id, end_ms: timeMs });
        let created: unknown = null;
        try {
          created = await callRawRpc("clip.create", {
            project_id: projectId,
            kind: target.kind,
            start_ms: timeMs,
            end_ms: target.endMs,
            title: (target.title || t("timeline.clip.defaultTitle")) + t("timeline.clip.tailSuffix"),
          });
        } catch (error) {
          await callRawRpc("clip.update", { id: target.id, end_ms: target.endMs }).catch(() => undefined);
          throw error;
        }
        const afterList = await readCandidates();
        const createdId = candidateIdOf(created) || afterList.find((candidate) => candidate.startMs === timeMs && candidate.endMs === target.endMs)?.id || null;
        if (createdId) setSelectedCandidateId(createdId);
        const after = snapshotCandidates(afterList, createdId);
        let activeNewId = createdId;
        recordClipSlice(
          before,
          after,
          t("menu.timeline.split"),
          formatClock(target.startMs / 1000) + " → " + formatClock(timeMs / 1000),
          {
            undo: async () => {
              if (activeNewId) await callRawRpc("clip.delete", { id: activeNewId });
              await callRawRpc("clip.update", { id: target.id, end_ms: target.endMs });
              await readCandidates();
            },
            redo: async () => {
              await callRawRpc("clip.update", { id: target.id, end_ms: timeMs });
              const again = await callRawRpc("clip.create", {
                project_id: projectId,
                kind: target.kind,
                start_ms: timeMs,
                end_ms: target.endMs,
                title: (target.title || t("timeline.clip.defaultTitle")) + t("timeline.clip.tailSuffix"),
              });
              activeNewId = candidateIdOf(again) || null;
              const list = await readCandidates();
              if (activeNewId) setSelectedCandidateId(activeNewId);
              applyClipSlice(snapshotCandidates(list, activeNewId));
            },
          },
        );
        feedback.reportText(t("timeline.clip.split"), "ok");
      } catch (caught: unknown) {
        feedback.reportText(resolveUnknownError(caught), "danger");
      }
    })();
  }, [candidates, feedback, projectId, readCandidates, recordClipSlice, snapshotCandidates]);

  const deleteSelectedClip = useCallback((): void => {
    const target = candidates.find((candidate) => candidate.id === selectedCandidateId);
    if (!projectId || !target) {
      feedback.reportText(t("timeline.clip.none"), "danger");
      return;
    }
    const before = snapshotCandidates();
    const targetIndex = candidates.findIndex((candidate) => candidate.id === target.id);
    void (async () => {
      try {
        await callRawRpc("clip.delete", { id: target.id });
        const afterList = await readCandidates();
        const nextSelected = afterList[Math.min(targetIndex, afterList.length - 1)]?.id ?? null;
        if (nextSelected) setSelectedCandidateId(nextSelected);
        const after = snapshotCandidates(afterList, nextSelected);
        let activeCreatedId = "";
        recordClipSlice(
          before,
          after,
          t("menu.timeline.delete"),
          target.title + " · " + formatClock(target.startMs / 1000) + " → " + formatClock(target.endMs / 1000),
          {
            undo: async () => {
              const created = await callRawRpc("clip.create", {
                project_id: projectId,
                kind: target.kind,
                start_ms: target.startMs,
                end_ms: target.endMs,
                title: target.title,
              });
              activeCreatedId = candidateIdOf(created) || "";
              const list = await readCandidates();
              if (activeCreatedId) setSelectedCandidateId(activeCreatedId);
              applyClipSlice(snapshotCandidates(list, activeCreatedId));
            },
            redo: async () => {
              if (activeCreatedId) await callRawRpc("clip.delete", { id: activeCreatedId });
              await readCandidates();
            },
          },
        );
        feedback.reportText(t("timeline.clip.deleted"), "ok");
      } catch (caught: unknown) {
        feedback.reportText(resolveUnknownError(caught), "danger");
      }
    })();
  }, [candidates, feedback, projectId, readCandidates, recordClipSlice, selectedCandidateId, snapshotCandidates]);

  const exportSelectedClip = useCallback((): void => {
    const target = candidates.find((candidate) => candidate.id === selectedCandidateId);
    if (!projectId || !target || !candidateSourcePath) {
      feedback.reportText(t("timeline.clip.exportEmpty"), "danger");
      return;
    }
    void callRawRpc("clip.export", { project_id: projectId, candidate_id: target.id })
      .then((raw) => {
        setLastExportJobId(candidateJobIdOf(raw));
        feedback.reportText(t("timeline.clip.exported"), "ok");
      })
      .catch((caught: unknown) => feedback.reportText(resolveUnknownError(caught), "danger"));
  }, [candidateSourcePath, candidates, feedback, projectId, selectedCandidateId]);

  /* ------------------------------------------------------- Keymap 命令接线 */

  useEffect(
    () =>
      registerTimelineCommandHandler((commandId: string): boolean => {
        switch (commandId) {
          case "transport.shuttleFwd":
            setShuttle((rate) => nextShuttleRate(rate, "l"));
            return true;
          case "transport.shuttleBack":
            setShuttle((rate) => nextShuttleRate(rate, "j"));
            return true;
          case "transport.shuttleStop":
            setShuttle(0);
            return true;
          case "transport.playPause":
            setShuttle((rate) => (rate === 0 ? 1 : 0));
            return true;
          case "transport.stepBack": {
            const next = Math.max(0, stepFrame(playheadRef.current, -1, DEFAULT_FPS));
            setPlayhead(next);
            broadcastSeek(next);
            return true;
          }
          case "transport.stepFwd": {
            const next = Math.max(0, stepFrame(playheadRef.current, 1, DEFAULT_FPS));
            setPlayhead(next);
            broadcastSeek(next);
            return true;
          }
          case "mark.in":
            setIn();
            return true;
          case "mark.out":
            setOut();
            return true;
          case "edit.splitAtPlayhead":
            splitAtPlayhead();
            return true;
          case "edit.rippleDelete":
            deleteSelectedClip();
            return true;
          case "timeline.toggleSnap":
            toggleSnap();
            return true;
          case "timeline.fitAll":
            fitToAll();
            return true;
          case "timeline.zoomIn":
            zoomBy(1.25);
            return true;
          case "timeline.zoomOut":
            zoomBy(1 / 1.25);
            return true;
          default:
            return false;
        }
      }),
    [broadcastSeek, deleteSelectedClip, fitToAll, setIn, setOut, splitAtPlayhead, toggleSnap, zoomBy],
  );

  // S / N 是磁吸的两个剪辑师同义键（PR 用 S、Resolve/剪映用 N）。三套方案都只绑
  // 其中一个，所以这里给"当前方案没绑的那个"补一条；已经由 Keymap 绑定的那个绝不再
  // 处理，否则一次按键分发两次 = 切两下等于没反应。
  useEffect(() => {
    const bound = String(keymap.bindings["timeline.toggleSnap"] ?? "").trim().toLowerCase();
    const aliases = ["s", "n"].filter((key) => key !== bound);
    if (aliases.length === 0) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const active = document.activeElement as HTMLElement | null;
      const tag = active?.tagName ?? "";
      if (tag === "INPUT" || tag === "TEXTAREA" || active?.isContentEditable) return;
      if (!aliases.includes(String(event.key || "").toLowerCase())) return;
      event.preventDefault();
      toggleSnap();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [keymap.bindings, toggleSnap]);

  /* ------------------------------------------------------- 滚轮：缩放 / 平移 */

  useEffect(() => {
    const node = stageRef.current;
    if (!node) return undefined;
    const onWheel = (event: WheelEvent): void => {
      const box = boundsRef.current;
      const width = Math.max(1, box.width);
      if (event.altKey) {
        event.preventDefault();
        const rect = node.getBoundingClientRect();
        const pointerX = event.clientX - rect.left;
        const factor = Math.exp(-event.deltaY * ZOOM_WHEEL_SENSITIVITY);
        setViewport((current) => zoomAroundAnchor(current, pointerX, width, factor, box));
        return;
      }
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        setViewport((current) => panViewport(current, event.deltaY + event.deltaX, box));
        return;
      }
      if (event.shiftKey) {
        event.preventDefault();
        setViewport((current) => panViewport(current, event.deltaY + event.deltaX, box));
        return;
      }
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        event.preventDefault();
        setViewport((current) => panViewport(current, event.deltaX, box));
      }
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => node.removeEventListener("wheel", onWheel);
  }, []);

  /* ------------------------------------------------- 多段子段交互（Batch 5） */

  const onRangeHandleDown = (
    event: React.PointerEvent<HTMLSpanElement>,
    edge: "start" | "end",
  ): void => {
    if (event.button !== 0 || !rangeEditing) return;
    event.stopPropagation();
    rangeDragRef.current = { index: activeIndex, edge };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      /* 极少数环境拿不到 capture，退化成不跟随 */
    }
  };

  const onRangeHandleMove = (event: React.PointerEvent<HTMLSpanElement>): void => {
    const drag = rangeDragRef.current;
    const node = stageRef.current;
    if (!drag || !node || !ranges) return;
    event.stopPropagation();
    const rect = node.getBoundingClientRect();
    const offset = Math.max(0, Math.min(rect.width, event.clientX - rect.left));
    const nextMs = Math.round(clampTime(snapTime(xToTime(viewport, offset))) * 1000);
    // moveRangeEdge 返回 null 表示「夹完没变化」或「不合法」：保持上一份草稿，不清空。
    const next = moveRangeEdge(ranges, drag.index, drag.edge, nextMs, Math.round(duration * 1000));
    if (!next) return;
    draftRangesRef.current = next;
    setDraftRanges(next);
  };

  const onRangeHandleUp = (event: React.PointerEvent<HTMLSpanElement>): void => {
    const drag = rangeDragRef.current;
    rangeDragRef.current = null;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      /* 指针已经释放 */
    }
    if (!drag) return;
    const next = draftRangesRef.current;
    if (!next) return;
    draftRangesRef.current = null;
    setDraftRanges(null);
    onRangesChange?.(next);
  };

  const splitActiveRange = useCallback((): void => {
    if (!rangeEditing) return;
    const next = splitRangeAt(shownRanges, activeIndex, Math.round(playheadRef.current * 1000), MIN_RANGE_MS);
    if (!next) {
      feedback.reportText(t("clip.subranges.splitHint"), "danger");
      return;
    }
    onRangesChange?.(next);
  }, [activeIndex, feedback, onRangesChange, rangeEditing, shownRanges]);

  const deleteActiveRange = useCallback((): void => {
    if (!rangeEditing) return;
    const next = removeRangeAt(shownRanges, activeIndex);
    if (!next) {
      feedback.reportText(t("clip.subranges.deleteHint"), "danger");
      return;
    }
    onRangesChange?.(next);
  }, [activeIndex, feedback, onRangesChange, rangeEditing, shownRanges]);

  /* ------------------------------------------------------- 主画布指针交互 */

  const onStagePointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    dragRef.current = { mode: "playhead", originX: event.clientX, originViewport: viewport };
    event.currentTarget.setPointerCapture(event.pointerId);
    seekToClientX(event.clientX);
  };

  const onStagePointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    if (!drag || drag.mode !== "playhead") return;
    seekToClientX(event.clientX);
  };

  const endDrag = (event: React.PointerEvent<HTMLDivElement>): void => {
    dragRef.current = null;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      /* 指针已经释放 */
    }
  };

  /* ------------------------------------------------------------ Minimap 交互 */

  const minimapPointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    // 把手是容器的子节点：React 的 currentTarget 永远是容器，必须从 event.target 往上找。
    const target = event.target as HTMLElement | null;
    const owner = target?.closest?.("[data-drag-mode]") as HTMLElement | null;
    const mode = (owner?.dataset.dragMode ?? event.currentTarget.dataset.dragMode ?? "minimap-move") as DragState["mode"];
    dragRef.current = { mode, originX: event.clientX, originViewport: viewport };
    minimapRef.current?.setPointerCapture(event.pointerId);
    event.stopPropagation();
  };

  const minimapPointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    const node = minimapRef.current;
    if (!drag || !node || drag.mode === "playhead") return;
    const rect = node.getBoundingClientRect();
    const width = Math.max(1, rect.width);
    if (duration <= 0) return;
    const deltaSeconds = ((event.clientX - drag.originX) / width) * duration;
    const origin = drag.originViewport;
    const originSpan = origin.secondsPerPixel * Math.max(1, stageWidth);
    const limits = secondsPerPixelLimits(bounds);
    const minSpan = limits.min * Math.max(1, stageWidth);

    if (drag.mode === "minimap-move") {
      const nextStart = Math.max(0, Math.min(Math.max(0, duration - originSpan), origin.start + deltaSeconds));
      setViewport({ start: nextStart, secondsPerPixel: origin.secondsPerPixel });
      return;
    }
    if (drag.mode === "minimap-start") {
      const originEnd = origin.start + originSpan;
      const nextStart = Math.max(0, Math.min(originEnd - minSpan, origin.start + deltaSeconds));
      const span = Math.max(minSpan, originEnd - nextStart);
      setViewport({ start: nextStart, secondsPerPixel: span / Math.max(1, stageWidth) });
      return;
    }
    const nextEnd = Math.max(origin.start + minSpan, Math.min(duration, origin.start + originSpan + deltaSeconds));
    const span = Math.max(minSpan, nextEnd - origin.start);
    setViewport({ start: origin.start, secondsPerPixel: span / Math.max(1, stageWidth) });
  };

  const minimapPointerUp = (event: React.PointerEvent<HTMLDivElement>): void => {
    dragRef.current = null;
    try {
      minimapRef.current?.releasePointerCapture(event.pointerId);
    } catch {
      /* 指针已经释放 */
    }
  };

  /* ------------------------------------------------------------- 时间码直输 */

  const beginTimecodeEdit = (): void => {
    setTimecodeDraft(formatTimecode(playheadRef.current, DEFAULT_FPS));
    setEditingTimecode(true);
  };

  const commitTimecode = (): void => {
    const parsed = parseTimecode(timecodeDraft, DEFAULT_FPS);
    if (parsed === null) {
      feedback.reportText(t("timeline.timecode.invalid"), "danger");
      setEditingTimecode(false);
      return;
    }
    const next = clampTime(parsed);
    setPlayhead(next);
    broadcastSeek(next);
    setViewport((current) => {
      const width = Math.max(1, boundsRef.current.width);
      const span = current.secondsPerPixel * width;
      const deltaSeconds = next - current.start - span / 2;
      return panViewport(current, deltaSeconds / current.secondsPerPixel, boundsRef.current);
    });
    setEditingTimecode(false);
  };

  const onTimecodeKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "Enter") {
      event.preventDefault();
      commitTimecode();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setEditingTimecode(false);
    }
  };

  /* --------------------------------------------------------------- 画布绘制 */

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const width = Math.max(1, Math.round(stageWidth));
    const ratio = Math.max(1, Math.min(4, Number.isFinite(dpr) && dpr > 0 ? dpr : 1));
    const pixelWidth = Math.round(width * ratio);
    const pixelHeight = Math.round(STAGE_HEIGHT * ratio);
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    canvas.style.width = width + "px";
    canvas.style.height = STAGE_HEIGHT + "px";

    const context = canvas.getContext("2d");
    if (!context) return;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, STAGE_HEIGHT);

    const styles = getComputedStyle(document.documentElement);
    const line = readToken(styles, "--line");
   const muted = readToken(styles, "--muted");
    /* 刻度字走 --text-2：--muted 在浅色 exhibition 下实测只有 3.58:1（暗色 4.30:1），
       不达 WCAG AA 4.5:1；--text-2 三套皮肤下都稳过。字号也从 10px 抬到 --text-xs（12px）。 */
    const rulerText = readToken(styles, "--text-2");
    const rulerFontPx = readToken(styles, "--text-xs") || "12px";
   const accent = readToken(styles, "--accent");
    const wash = readToken(styles, "--active-wash");
    const panel2 = readToken(styles, "--panel-2");

    // 波形底槽
    context.fillStyle = panel2;
    context.fillRect(0, WAVE_TOP, width, WAVE_HEIGHT);

    // 刻度尺
    const step = TICK_STEPS.find((candidate) => candidate / viewport.secondsPerPixel >= MIN_TICK_PIXELS)
      ?? TICK_STEPS[TICK_STEPS.length - 1];
    const firstTick = Math.floor(viewport.start / step) * step;
    context.strokeStyle = line;
    context.fillStyle = rulerText;
    context.lineWidth = 1;
    context.font = rulerFontPx + " " + readToken(styles, "--font-mono").replace(/"/g, "");
    context.textBaseline = "top";
    for (let time = firstTick; time <= viewport.start + width * viewport.secondsPerPixel + step; time += step) {
      const x = Math.round(timeToX(viewport, time)) + 0.5;
      if (x < -1 || x > width + 1) continue;
      context.beginPath();
      context.moveTo(x, 0);
      context.lineTo(x, RULER_HEIGHT);
      context.stroke();
      const label = rulerLabel(time);
      const labelWidth = context.measureText(label).width;
      if (x + 4 + labelWidth > width - 2) {
        context.textAlign = "right";
        context.fillText(label, Math.min(width - 2, Math.max(labelWidth + 2, x)), 3);
        context.textAlign = "left";
      } else {
        context.fillText(label, x + 4, 3);
      }
    }

    // 波形
    if (peaks.length > 0 && duration > 0) {
      const centerY = WAVE_TOP + WAVE_HEIGHT / 2;
      const amplitude = (WAVE_HEIGHT / 2) * 0.92;
      context.strokeStyle = accent;
      context.globalAlpha = 0.75;
      context.beginPath();
      for (let x = 0; x < width; x += 1) {
        const time = xToTime(viewport, x);
        if (time < 0 || time > duration) continue;
        const index = Math.min(peaks.length - 1, Math.max(0, Math.floor((time / duration) * peaks.length)));
        const value = Math.max(0, Math.min(255, peaks[index])) / 255;
        const height = Math.max(0.5, value * amplitude);
        context.moveTo(x + 0.5, centerY - height);
        context.lineTo(x + 0.5, centerY + height);
      }
      context.stroke();
      context.globalAlpha = 1;
    }

    // 入出点高亮
    if (inPoint !== null || outPoint !== null) {
      const startTime = inPoint ?? 0;
      const endTime = outPoint ?? (duration > 0 ? duration : viewport.start + width * viewport.secondsPerPixel);
      const left = Math.max(0, Math.min(width, timeToX(viewport, startTime)));
      const right = Math.max(0, Math.min(width, timeToX(viewport, endTime)));
      if (right > left) {
        context.fillStyle = wash;
        context.fillRect(left, RANGE_TOP, right - left, RANGE_HEIGHT);
        context.strokeStyle = accent;
        context.beginPath();
        context.moveTo(Math.round(left) + 0.5, RANGE_TOP);
        context.lineTo(Math.round(left) + 0.5, RANGE_TOP + RANGE_HEIGHT);
        context.moveTo(Math.round(right) + 0.5, RANGE_TOP);
        context.lineTo(Math.round(right) + 0.5, RANGE_TOP + RANGE_HEIGHT);
        context.stroke();
      }
    }

    // 多段子段带（Batch 5）：激活段用强调色，其余保留段用淡强调色。
    if (shownRanges.length > 0) {
      for (let index = 0; index < shownRanges.length; index += 1) {
        const row = shownRanges[index];
        const left = Math.max(0, Math.min(width, timeToX(viewport, row.startMs / 1000)));
        const right = Math.max(0, Math.min(width, timeToX(viewport, row.endMs / 1000)));
        if (right <= left) continue;
        const isActive = index === activeIndex;
        context.globalAlpha = isActive ? 0.85 : 0.32;
        context.fillStyle = isActive ? accent : wash;
        context.fillRect(left, RANGE_TOP, right - left, RANGE_HEIGHT);
        context.globalAlpha = 1;
        context.strokeStyle = accent;
        context.lineWidth = isActive ? 2 : 1;
        context.strokeRect(Math.round(left) + 0.5, RANGE_TOP + 0.5, Math.max(1, right - left - 1), RANGE_HEIGHT - 1);
        context.lineWidth = 1;
      }
    }

    // 已剔除水段：低透明度灰底 + 斜纹，悬停理由交给 DOM 覆盖层的 title。
    if (shownDropped.length > 0) {
      for (const row of shownDropped) {
        const left = Math.max(0, Math.min(width, timeToX(viewport, row.startMs / 1000)));
        const right = Math.max(0, Math.min(width, timeToX(viewport, row.endMs / 1000)));
        if (right <= left) continue;
        context.globalAlpha = 0.16;
        context.fillStyle = muted;
        context.fillRect(left, RANGE_TOP, right - left, RANGE_HEIGHT);
        context.globalAlpha = 0.4;
        context.strokeStyle = muted;
        context.beginPath();
        for (let x = left; x < right; x += 6) {
          context.moveTo(x, RANGE_TOP + RANGE_HEIGHT);
          context.lineTo(Math.min(right, x + 6), RANGE_TOP);
        }
        context.stroke();
        context.globalAlpha = 1;
      }
    }

    // 播放头（红/强调线，与 DOM 游标同坐标）
    const playheadX = Math.round(timeToX(viewport, playhead)) + 0.5;
    if (playheadX >= 0 && playheadX <= width) {
      context.strokeStyle = accent;
      context.lineWidth = 1;
      context.beginPath();
      context.moveTo(playheadX, 0);
      context.lineTo(playheadX, STAGE_HEIGHT);
      context.stroke();
    }
    context.lineWidth = 1;
    context.globalAlpha = 1;
  }, [
    activeIndex,
    bounds,
    dpr,
    duration,
    inPoint,
    outPoint,
    peaks,
    playhead,
    shownDropped,
    shownRanges,
    skinTick,
    stageWidth,
    viewport,
  ]);

  /* ------------------------------------------------------------------ 派生值 */

  const cacheInput = useMemo(
    () => ({
      duration,
      proxy: proxy ? { status: proxy.status, progress: proxy.progress } : null,
      waveform,
    }),
    [duration, proxy, waveform],
  );
  const cacheSegments = useMemo(() => buildCacheSegments(cacheInput), [cacheInput]);
  const cacheState = useMemo(() => resolveCacheBarState(cacheInput), [cacheInput]);
  const proxyProgress = proxyProgressPercent(cacheInput);

  const zoomLimits = secondsPerPixelLimits(bounds);
  const zoomMultiplier = zoomLimits.max / Math.max(1e-9, viewport.secondsPerPixel);

  const visible = Math.max(1, stageWidth);
  const minimapLeft = duration > 0 ? Math.max(0, Math.min(100, (viewport.start / duration) * 100)) : 0;
  const minimapWidth =
    duration > 0
      ? Math.max(1.5, Math.min(100 - minimapLeft, ((visible * viewport.secondsPerPixel) / duration) * 100))
      : 100;

  // 右键菜单文案由 buildTimelineMenu 内部 t() 现取：语言变了要重建。
  const locale = useLocale();
  const menuGroups = useMemo(
    () =>
      buildTimelineMenu({
        playheadMs: playhead * 1000,
        clipId: selectedCandidateId,
        sourcePath: candidateSourcePath,
        canExport: Boolean(selectedCandidateId && candidateSourcePath),
        bindings: keymap.bindings,
        onSplitAtPlayhead: splitAtPlayhead,
        onSetIn: setIn,
        onSetOut: setOut,
        onSnapToSentence: () => {
          const next = snapToNearestBoundary(
            playhead * 1000,
            boundaries.map((value) => value * 1000),
          );
          const snapped = clampTime(next / 1000);
          setPlayhead(snapped);
          broadcastSeek(snapped);
        },
        onDeleteClip: deleteSelectedClip,
        onExportClip: exportSelectedClip,
        onResult: feedback.report,
      }),
    [
      boundaries,
      broadcastSeek,
      clampTime,
      deleteSelectedClip,
      exportSelectedClip,
      feedback.report,
      keymap.bindings,
      locale,
      playhead,
      candidateSourcePath,
      selectedCandidateId,
      setIn,
      setOut,
      splitAtPlayhead,
    ],
  );

  const cacheLabel = t(CACHE_LABEL_KEYS[cacheState]);

  return (
    <div
      className="wb-panel"
      data-panel="timeline"
      data-shuttle-rate={shuttle}
      data-zoom-spp={viewport.secondsPerPixel}
      data-zoom-start={viewport.start}
    >
      <div className="wb-panel__body wb-timeline wb-pro-surface">
        <div className="wb-timeline__head">
          <span className="wb-timeline__title">
            <Icon icon={Scissors} size={12} /> {t("menu.timelineTitle")}
          </span>
          {editingTimecode ? (
            <input
              className="wb-timeline__tc-input tnum"
              data-testid="timeline-timecode-input"
              value={timecodeDraft}
              placeholder={t(TIMECODE_PLACEHOLDER_KEY)}
              onChange={(event) => setTimecodeDraft(event.target.value)}
              onKeyDown={onTimecodeKeyDown}
              onBlur={() => setEditingTimecode(false)}
              autoFocus
              spellCheck={false}
              aria-label={t("timeline.timecode.edit")}
            />
          ) : (
            <button
              type="button"
              className="wb-timeline__tc tnum"
              data-testid="timeline-playhead"
              title={t("timeline.timecode.edit")}
              onClick={beginTimecodeEdit}
            >
              {formatTimecode(playhead, fps)}
            </button>
          )}
          <span className="wb-timeline__io tnum" data-testid="timeline-io">
            {formatClock(inPoint)} → {formatClock(outPoint)}
          </span>
          {inPoint !== null || outPoint !== null ? (
            <button
              type="button"
              className="wb-icon-btn wb-timeline__clear-range"
              data-testid="timeline-clear-range"
              title={t("menu.timeline.setIn") + " / " + t("menu.timeline.setOut")}
              aria-label={t("menu.timeline.setIn") + " / " + t("menu.timeline.setOut")}
              onClick={clearRange}
            >
              <Icon icon={X} size={12} />
            </button>
          ) : null}
          {rangeEditing && canSplitRange ? (
            <button
              type="button"
              className="wb-button wb-button--ghost wb-timeline__range-btn"
              data-testid="timeline-range-split"
              title={t("clip.subranges.splitHint")}
              onClick={splitActiveRange}
            >
              {t("clip.subranges.split")}
            </button>
          ) : null}
          {rangeEditing && canDeleteRange ? (
            <button
              type="button"
              className="wb-button wb-button--ghost wb-button--ghost-danger wb-timeline__range-btn"
              data-testid="timeline-range-delete"
              title={t("clip.subranges.deleteHint")}
              onClick={deleteActiveRange}
            >
              {t("clip.subranges.delete")}
            </button>
          ) : null}
          <span className="wb-timeline__spacer" />
          {shuttle !== 0 ? (
            <span className="wb-timeline__shuttle tnum" data-testid="timeline-shuttle">
              {t("timeline.shuttle.rate", { rate: shuttle })}
            </span>
          ) : null}
          <button
            type="button"
            className="wb-timeline__snap"
            data-testid="timeline-snap-toggle"
            data-state={snapEnabled ? "on" : "off"}
            title={snapEnabled ? t("timeline.snap.on") : t("timeline.snap.off")}
            aria-pressed={snapEnabled}
           onClick={toggleSnap}
         >
           <Icon icon={Magnet} size={12} />
            <span>{t("timeline.snap.label")}</span>
         </button>
          <button
            type="button"
            className="wb-icon-btn wb-timeline__fit"
            data-testid="timeline-fit-all"
            title={t("timeline.fit")}
            aria-label={t("timeline.fit")}
            onClick={fitToAll}
          >
            <Icon icon={Maximize2} size={12} />
          </button>
          <ScrubbyNumberInput
            label={t("keymap.cmd.timeline.zoomIn")}
            /* 读数用百分比而不是 × 倍率：「1.50×」和「2.00×」在控件里和关闭叉号长得一样，
             * 改成 100% / 150% / 200% 之后不可能再被读成「关掉」。 */
            value={Math.round(zoomMultiplier * 100)}
            defaultValue={100}
            min={100}
            max={Math.max(100, Math.round(zoomLimits.max / zoomLimits.min) * 100)}
            step={25}
            precision={0}
            unit={t("timeline.zoom.unit")}
            onChange={(percent) => applyZoomMultiplier(percent / 100)}
            testId="timeline-zoom-scrubby"
          />
        </div>

        <div
          className="wb-timeline__cachebar"
          data-testid="timeline-cache-bar"
          data-state={cacheState}
          role="presentation"
          title={t("timeline.cache.title", { state: cacheLabel })}
        >
          {cacheSegments.map((segment) => (
            <span
              key={segment.id}
              className="wb-timeline__cachebar-seg"
              data-state={segment.state}
              style={{
                left: duration > 0 ? (segment.start / duration) * 100 + "%" : "0%",
                width: duration > 0 ? ((segment.end - segment.start) / duration) * 100 + "%" : "100%",
              }}
            />
          ))}
          {cacheState === "building" ? (
            <span
              className="wb-timeline__cachebar-progress"
              style={{ width: Math.max(0, Math.min(100, proxyProgress)) + "%" }}
            />
          ) : null}
        </div>

        <div
          ref={minimapRef}
          className="wb-timeline__minimap"
          data-testid="timeline-minimap"
          data-drag-mode="minimap-move"
          title={t("timeline.minimap.hint")}
          onPointerDown={minimapPointerDown}
          onPointerMove={minimapPointerMove}
          onPointerUp={minimapPointerUp}
          onPointerCancel={minimapPointerUp}
        >
          <span
            className="wb-timeline__minimap-window"
            data-testid="timeline-minimap-window"
            data-drag-mode="minimap-move"
            style={{ left: minimapLeft + "%", width: minimapWidth + "%" }}
          >
            <span
              className="wb-timeline__minimap-handle"
              data-edge="start"
              data-drag-mode="minimap-start"
              data-testid="timeline-minimap-handle-start"
            />
            <span
              className="wb-timeline__minimap-handle"
              data-edge="end"
              data-drag-mode="minimap-end"
              data-testid="timeline-minimap-handle-end"
            />
          </span>
        </div>

        <ContextMenu items={menuGroups} contentTestId="timeline-context-menu" maxWidth={300}>
          <div
            ref={stageRef}
            className="wb-timeline__stage"
            data-testid="timeline-track"
            data-clip-count={candidates.length}
            data-selected-clip={selectedCandidateId ?? ""}
            data-clip-ranges={candidates
              .map((candidate) => (candidate.startMs / 1000).toFixed(3) + "-" + (candidate.endMs / 1000).toFixed(3))
              .join(",")}
            data-candidate-ids={candidates.map((candidate) => candidate.id).join(",")}
            data-export-job={lastExportJobId}
            role="slider"
            tabIndex={0}
            aria-label={t("timeline.canvas.label")}
            aria-valuemin={0}
            aria-valuemax={duration > 0 ? duration : 0}
            aria-valuenow={Math.round(playhead * 1000) / 1000}
            onPointerDown={onStagePointerDown}
            onPointerMove={onStagePointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
          >
            <canvas ref={canvasRef} className="wb-timeline__canvas" data-testid="timeline-canvas" />
            <div
              className="wb-timeline__cursor"
              data-testid="timeline-playhead-line"
              style={{ left: Math.round(timeToX(viewport, playhead)) + "px" }}
            />
            {stageWidth > 0
              ? shownRanges.map((row, index) => {
                  const left = timeToX(viewport, row.startMs / 1000);
                  const right = timeToX(viewport, row.endMs / 1000);
                  if (right <= 0 || left >= stageWidth) return null;
                  return (
                    <span
                      key={"keep-" + String(index)}
                      className="wb-timeline__range"
                      data-testid="timeline-range"
                      data-active={index === activeIndex ? "true" : "false"}
                      title={row.label || t("clip.subranges.keep")}
                      style={{
                        left: left + "px",
                        top: RANGE_TOP + "px",
                        width: Math.max(1, right - left) + "px",
                        height: RANGE_HEIGHT + "px",
                      }}
                      onClick={() => onSelectRange?.(index, row.startMs)}
                      onPointerDown={(event) => event.stopPropagation()}
                    />
                  );
                })
              : null}
            {stageWidth > 0
              ? shownDropped.map((row, index) => {
                  const left = timeToX(viewport, row.startMs / 1000);
                  const right = timeToX(viewport, row.endMs / 1000);
                  if (right <= 0 || left >= stageWidth) return null;
                  return (
                    <span
                      key={"drop-" + String(index)}
                      className="wb-timeline__drop"
                      data-testid="timeline-drop"
                      title={row.reason ? t("clip.subranges.reason", { reason: row.reason }) : t("clip.subranges.drop")}
                      style={{
                        left: left + "px",
                        top: RANGE_TOP + "px",
                        width: Math.max(1, right - left) + "px",
                        height: RANGE_HEIGHT + "px",
                      }}
                    />
                  );
                })
              : null}
            {rangeEditing && activeRange && stageWidth > 0
              ? (["start", "end"] as const).map((edge) => {
                  const x = timeToX(viewport, (edge === "start" ? activeRange.startMs : activeRange.endMs) / 1000);
                  return (
                    <span
                      key={edge}
                      className="wb-timeline__range-handle"
                      data-edge={edge}
                      data-testid={"timeline-range-handle-" + edge}
                      title={t("clip.subranges.handle")}
                      style={{ left: x + "px", top: RANGE_TOP + "px", height: RANGE_HEIGHT + "px" }}
                      onPointerDown={(event) => onRangeHandleDown(event, edge)}
                      onPointerMove={onRangeHandleMove}
                      onPointerUp={onRangeHandleUp}
                      onPointerCancel={onRangeHandleUp}
                    />
                  );
                })
              : null}
            {waveform === "none" && peaks.length === 0 ? (
              <span className="wb-timeline__wave-hint">{t("timeline.waveform.empty")}</span>
            ) : null}
            {waveform === "building" ? (
              <span className="wb-timeline__wave-hint">{t("timeline.waveform.loading")}</span>
            ) : null}
            {waveform === "error" ? (
              <span className="wb-timeline__wave-hint" data-state="error" data-testid="timeline-waveform-error">
                <span className="wb-timeline__wave-reason">
                  {t("timeline.waveform.errorDetail", {
                    reason: waveformError || t("timeline.waveform.errorUnknown"),
                  })}
                </span>
                <button
                  type="button"
                  className="wb-button wb-button--secondary wb-timeline__wave-retry"
                  data-testid="timeline-waveform-retry"
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    retryWaveform();
                  }}
                >
                  {t("timeline.waveform.retry")}
                </button>
              </span>
            ) : null}
          </div>
        </ContextMenu>
        {feedback.node}
      </div>
    </div>
  );
}
