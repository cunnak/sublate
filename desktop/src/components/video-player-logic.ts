/**
 * video-player-logic.ts —— 统一视频播放器的纯逻辑层（Post-M6 B3）。
 * ---------------------------------------------------------------------------
 * 播放器本身只做 DOM 接线；下面这些可单独测试的纯函数负责：
 *   1. 代理优先 / 原片兜底的媒体源解析（media.proxy.status 的投影）；
 *   2. 当前句判定（字幕叠字与字幕行 active 高亮共用同一套半开区间语义）；
 *   3. 试看片段的终点判定；
 *   4. 播放器时间码与倍速档位。
 * 不碰 DOM、不发 RPC，方便 QA 用纯函数夹具覆盖边界。
 */

/** 代理状态投影：未知值一律按 none 处理，不让一个脏值把播放器变成黑屏。 */
export type PlaybackProxyState = "none" | "queued" | "building" | "ready" | "error";

/** media.proxy.status 的结构子集（只依赖播放器用到的字段）。 */
export interface ProxyStatusLike {
  project_id?: string;
  status?: string;
  progress?: number;
  proxy_path?: string;
  codec?: string;
  reason?: string;
}

export interface PlaybackMediaInput {
  /** 原片绝对路径（来自 subtitle.get / clip.candidates / library.get）。 */
  sourcePath?: string;
  /** media.proxy.status 的载荷；null/undefined 表示还没拿到。 */
  proxyStatus?: ProxyStatusLike | null;
  /** 代理就绪时是否优先播放代理（默认 true）。 */
  preferProxy?: boolean;
}

export interface PlaybackMediaResolution {
  /** 实际送进 video 元素的绝对路径；空字符串 = 没有可播放源。 */
  activePath: string;
  /** 当前播放的是代理、原片还是什么都没有。 */
  activeKind: "proxy" | "source" | "none";
  /** 归一化后的原片路径。 */
  sourcePath: string;
  /** 代理就绪时的代理路径；未就绪一律为空。 */
  proxyPath: string;
  proxyState: PlaybackProxyState;
  /** 0–100 的整数进度，非就绪状态也保留（缓存色条 / 角标共用）。 */
  proxyPercent: number;
  /** 两种源都存在时才允许切换。 */
  canSwitchSource: boolean;
  canSwitchProxy: boolean;
  /** 原片存在、代理未就绪且不在生成中时可点「生成代理」。 */
  canGenerateProxy: boolean;
}

function normalizeProxyStatus(value: string | undefined): PlaybackProxyState {
  switch (value) {
    case "queued":
    case "building":
    case "ready":
    case "error":
      return value;
    default:
      return "none";
  }
}

function cleanPath(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function clampPercent(value: unknown): number {
  const numeric = typeof value === "number" && Number.isFinite(value) ? value : 0;
  return Math.max(0, Math.min(100, Math.round(numeric)));
}

/** 代理优先 / 原片兜底：代理就绪且用户没切回原片时走代理；原片缺失时反用代理。 */
export function resolvePlaybackMedia(input: PlaybackMediaInput): PlaybackMediaResolution {
  const sourcePath = cleanPath(input.sourcePath);
  const proxyStatus = input.proxyStatus ?? null;
  const proxyState = normalizeProxyStatus(proxyStatus?.status);
  const proxyPath = proxyState === "ready" ? cleanPath(proxyStatus?.proxy_path) : "";
  const preferProxy = input.preferProxy !== false;

  let activeKind: PlaybackMediaResolution["activeKind"] = "none";
  let activePath = "";
  if (preferProxy && proxyPath) {
    activeKind = "proxy";
    activePath = proxyPath;
  } else if (sourcePath) {
    activeKind = "source";
    activePath = sourcePath;
  } else if (proxyPath) {
    activeKind = "proxy";
    activePath = proxyPath;
  }

  const both = Boolean(sourcePath && proxyPath);
  return {
    activePath,
    activeKind,
    sourcePath,
    proxyPath,
    proxyState,
    proxyPercent: clampPercent(proxyStatus?.progress),
    canSwitchSource: both,
    canSwitchProxy: both,
    canGenerateProxy:
      Boolean(sourcePath) &&
      !proxyPath &&
      proxyState !== "queued" &&
      proxyState !== "building",
  };
}

/** 从 library.get 载荷里取原片路径：优先 kind === "source" 的资产，其次 project.source_path。 */
export function extractLibrarySourcePath(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const root = payload as Record<string, unknown>;
  const project =
    root.project && typeof root.project === "object" && !Array.isArray(root.project)
      ? (root.project as Record<string, unknown>)
      : root;
  const assets = Array.isArray(project.assets) ? project.assets : [];
  for (const item of assets) {
    if (!item || typeof item !== "object") continue;
    const asset = item as Record<string, unknown>;
    if (asset.kind !== "source") continue;
    const path = cleanPath(asset.path);
    if (path) return path;
  }
  return cleanPath(project.source_path);
}

/** 字幕行/片段的最小结构：半开区间 [startMs, endMs)，最后一段含右端点。 */
export interface TimedText {
  startMs: number;
  endMs: number;
}

/** 当前时间落在哪一条字幕/片段上；重叠时按顺序取第一条。 */
export function findActiveSubtitle<T extends TimedText>(segments: readonly T[], timeMs: number): T | null {
  if (!Number.isFinite(timeMs)) return null;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    const start = Number(segment.startMs);
    const end = Number(segment.endMs);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const effectiveEnd = Math.max(end, start);
    if (timeMs < start) continue;
    if (timeMs < effectiveEnd) return segment;
    const isLast = index === segments.length - 1;
    if (isLast && timeMs <= effectiveEnd) return segment;
  }
  return null;
}

/** 兼容旧调用名：片段定位与字幕定位共用同一套半开区间语义。 */
export const findActiveSegment = findActiveSubtitle;

/** 试看片段是否已到终点（契约容差 20ms）。 */
export function shouldStopAtSegmentEnd(
  currentMs: number,
  range: TimedText | null | undefined,
  toleranceMs = 20,
): boolean {
  if (!range) return false;
  const start = Number(range.startMs);
  const end = Number(range.endMs);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return false;
  return currentMs >= end - Math.max(0, toleranceMs);
}

/** 播放器时间码：定宽 HH:MM:SS.mmm，等宽字型下不跳位。 */
export function formatPlayerTimecode(ms: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(ms) ? ms : 0));
  const hours = Math.floor(total / 3600000);
  const minutes = Math.floor((total % 3600000) / 60000);
  const seconds = Math.floor((total % 60000) / 1000);
  const millis = total % 1000;
  const pad = (value: number, width: number): string => String(value).padStart(width, "0");
  return pad(hours, 2) + ":" + pad(minutes, 2) + ":" + pad(seconds, 2) + "." + pad(millis, 3);
}

/** 倍速档位：只允许这六档，越界或非数值一律夹到最近合法值。 */
export const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

export function clampPlaybackRate(rate: number): number {
  if (!Number.isFinite(rate)) return 1;
  let closest: number = PLAYBACK_RATES[0];
  for (const candidate of PLAYBACK_RATES) {
    if (Math.abs(candidate - rate) < Math.abs(closest - rate)) closest = candidate;
  }
  return closest;
}

/** 视频总时长：优先真实 metadata，其次调用方传入的项目时长。 */
export function resolvePlaybackDuration(videoDurationMs: number, fallbackDurationMs: number): number {
  if (Number.isFinite(videoDurationMs) && videoDurationMs > 0) return Math.round(videoDurationMs);
  if (Number.isFinite(fallbackDurationMs) && fallbackDurationMs > 0) return Math.round(fallbackDurationMs);
  return 0;
}

/* ------------------------------------------------- 多段跳播（长录播 Batch 5） */

/** 多段试看的最小结构：与 ClipRange 同形，但不引入 timeline 层的类型。 */
export interface PlaybackRange {
  startMs: number;
  endMs: number;
}

export interface MultiRangeAdvance {
  /** 推进后的激活下标；没有下一段时保持当前下标。 */
  nextIndex: number;
  /** 需要跳到的毫秒；null = 不用跳。 */
  seekMs: number | null;
  /** 最后一段播完（或整段越界）时为 true，播放器据此暂停。 */
  stop: boolean;
}

export interface MultiRangeProgress {
  /** 已播的有效时长（不含被剔除的水段）。 */
  elapsedMs: number;
  /** 有效总时长。 */
  totalMs: number;
  /** 第几段（从 1 起）。 */
  index: number;
  /** 一共几段。 */
  count: number;
}

function rangeLength(range: PlaybackRange): number {
  const start = Number(range.startMs);
  const end = Number(range.endMs);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 0;
  return end - start;
}

/**
 * 多段试看的推进判定。
 * 播放头到达当前段末尾（容差 20ms）就跳到下一段起点；最后一段播完直接停。
 * 播放头落在所有子段之后（越界）同样按「播完」处理，避免停在片尾空转。
 */
export function resolveMultiRangeAdvance(
  ranges: readonly PlaybackRange[],
  activeIndex: number,
  currentMs: number,
  toleranceMs = 20,
): MultiRangeAdvance {
  if (!Array.isArray(ranges) || ranges.length === 0) {
    return { nextIndex: activeIndex, seekMs: null, stop: false };
  }
  const index = Number.isInteger(activeIndex) && activeIndex >= 0 && activeIndex < ranges.length ? activeIndex : 0;
  const active = ranges[index];
  const start = Number(active.startMs);
  const end = Number(active.endMs);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return { nextIndex: index, seekMs: null, stop: true };
  }
  const tolerance = Math.max(0, toleranceMs);
  const last = ranges[ranges.length - 1];
  const lastEnd = Number(last.endMs);
  // 越界（比最后一段的终点还晚）一律按播完处理。
  if (Number.isFinite(lastEnd) && currentMs > lastEnd + tolerance) {
    return { nextIndex: index, seekMs: null, stop: true };
  }
  if (currentMs < end - tolerance) {
    return { nextIndex: index, seekMs: null, stop: false };
  }
  if (index + 1 < ranges.length) {
    const next = ranges[index + 1];
    const nextStart = Number(next.startMs);
    if (Number.isFinite(nextStart)) {
      return { nextIndex: index + 1, seekMs: Math.max(0, nextStart), stop: false };
    }
  }
  return { nextIndex: index, seekMs: null, stop: true };
}

/** 有效进度：把当前段之前的整段时长加总，再加上当前段内已播部分。 */
export function resolveMultiRangeProgress(
  ranges: readonly PlaybackRange[],
  activeIndex: number,
  currentMs: number,
): MultiRangeProgress {
  const list = Array.isArray(ranges) ? ranges : [];
  const count = list.length;
  if (count === 0) return { elapsedMs: 0, totalMs: 0, index: 0, count: 0 };
  const index = Number.isInteger(activeIndex) && activeIndex >= 0 && activeIndex < count ? activeIndex : 0;
  let totalMs = 0;
  let elapsedMs = 0;
  for (let i = 0; i < count; i += 1) {
    const length = rangeLength(list[i]);
    totalMs += length;
    if (i < index) elapsedMs += length;
  }
  const active = list[index];
  const start = Number(active.startMs);
  const end = Number(active.endMs);
  if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
    const inside = Math.max(0, Math.min(end - start, currentMs - start));
    elapsedMs += inside;
  }
  return { elapsedMs: Math.round(elapsedMs), totalMs: Math.round(totalMs), index: index + 1, count };
}

