/**
 * 平台适配边界（D12 §12.3）：断屏坐标回笼算法的唯一入口面。
 * 主进程从这里取，渲染层不复制该算法（需要回笼时走 layout.clampBounds）。
 */
export {
  WB_CLAMP_MIN_HEIGHT,
  WB_CLAMP_MIN_WIDTH,
  WB_MIN_VISIBLE_OVERLAP,
  clampBoundsToWorkArea,
  rectsOverlapAtLeast,
} from "./bounds";
export type { ClampBoundsResult, RectBounds, WorkAreaLike } from "./bounds";
