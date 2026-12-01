/**
 * cache-bar.ts —— 时间轴顶部 4px 缓存状态色条的纯逻辑（M5-2）。
 * ---------------------------------------------------------------------------
 * D8 第 1 条把色条钉成四态：未缓存（灰）/ 计算中（琥珀）/ 就绪（绿）/ 失败（红）。
 * 这里只做**状态投影**：把 `media.proxy.status` 与波形状态折成四态 + 分段区间，
 * 颜色由 `styles/m5.css` 的语义变量决定（`--line` / `--ember` / `--ok` / `--danger`），
 * 本文件不出现任何色值。
 *
 * 关于"分段"的诚实口径：M5 的后端只给**项目级**代理与波形状态（没有逐段缓存图），
 * 所以这里如实投影成"覆盖全片的一段"，不伪造"前 30% 已就绪"这种后端没给的信息。
 * 代理构建进度另有 `progress` 字段，由面板画一条细进度叠加，而不是切段。
 */
import type { MediaProxyState } from "../../shared/ipc-contract";

/** 缓存色条四态。 */
export type CacheBarState = "none" | "building" | "ready" | "error";

/** 波形（`audio.peaks`）的投影状态。 */
export type WaveformState = "none" | "building" | "ready" | "error";

/** 一段同色区间（秒）。 */
export interface CacheSegment {
  /** React key；同一投影内稳定。 */
  id: string;
  start: number;
  end: number;
  state: CacheBarState;
}

export interface CacheBarInput {
  /** 全片时长（秒）；≤ 0 时不出段。 */
  duration: number;
  /** `media.proxy.status` 的投影；`null` 表示还没拿到（按未缓存画）。 */
  proxy: { status: MediaProxyState; progress: number } | null;
  /** 波形状态。 */
  waveform: WaveformState;
}

/** 单条腿的状态 → 四态。`queued` 与 `building` 同属"计算中"。 */
export function cacheStateOfLeg(leg: MediaProxyState | WaveformState): CacheBarState {
  if (leg === "ready") return "ready";
  if (leg === "error") return "error";
  if (leg === "queued" || leg === "building") return "building";
  return "none";
}

/**
 * 两条腿合成一条：**坏消息优先**。
 *
 * 失败 > 计算中 > 未缓存 > 就绪。理由：色条是"能不能安心拖时间轴"的一眼判断，
 * 任何一条腿坏了都必须先显红；把红藏在绿后面等于让用户拿坏代理去剪。
 */
export function combineCacheStates(a: CacheBarState, b: CacheBarState): CacheBarState {
  const order: CacheBarState[] = ["error", "building", "none", "ready"];
  for (const state of order) {
    if (a === state || b === state) return state;
  }
  return "none";
}

/** 把代理 + 波形投影成色条状态。 */
export function resolveCacheBarState(input: CacheBarInput): CacheBarState {
  const proxyState = input.proxy ? cacheStateOfLeg(input.proxy.status) : "none";
  return combineCacheStates(proxyState, cacheStateOfLeg(input.waveform));
}

/**
 * 投影成可渲染的分段。
 *
 * 时长未知时返回空数组（面板据此不画色条，而不是画一条满宽的假绿）。
 */
export function buildCacheSegments(input: CacheBarInput): CacheSegment[] {
  const duration = Number.isFinite(input.duration) && input.duration > 0 ? input.duration : 0;
  if (duration <= 0) return [];
  return [
    {
      id: "cache-all",
      start: 0,
      end: duration,
      state: resolveCacheBarState(input),
    },
  ];
}

/** 代理构建进度（0..100），取不到时为 0；只用于色条上的细进度叠加。 */
export function proxyProgressPercent(input: CacheBarInput): number {
  const raw = input.proxy ? input.proxy.progress : 0;
  if (!Number.isFinite(raw)) return 0;
  return Math.max(0, Math.min(100, raw));
}
