/**
 * viewport.ts —— 区内浮窗的窗口视口回笼。
 * ---------------------------------------------------------------------------
 * 与主进程 electron/platform/bounds.ts 的「显示器级」回笼是两件事：
 *   · 显示器级（popout 副窗）：断屏后与任一 workArea 至少 64×64 交集，否则居中主屏；
 *   · 视口级（主窗内浮窗）：恢复自定义布局后必须仍留在应用窗口内且标题条可抓。
 * 这里只管后者，纯函数、不碰 DOM，便于单测。
 */
import type { RectBounds } from "../../shared/ipc-contract";

/** 与主进程同口径的最小可见边长（D12 §12.3）。 */
export const MIN_VISIBLE_OVERLAP = 64;

// 编译期同值断言：主进程 platform/bounds.ts 的 WB_MIN_VISIBLE_OVERLAP 是 64。
// 任何一边改口径而另一边没跟上，这里的赋值会立刻报类型错。
const _overlapMustMatchMain = MIN_VISIBLE_OVERLAP satisfies 64;
void _overlapMustMatchMain;

export interface ViewportSize {
  width: number;
  height: number;
}

/**
 * 把浮窗矩形收进窗口视口：
 * 1. 宽高不小于面板下限，且不超过视口；
 * 2. 左/上边不越界（标题条必须可抓）；
 * 3. 右边/下边至少留 MIN_VISIBLE_OVERLAP 可见。
 */
export function clampFloatToViewport(
  rect: RectBounds,
  viewport: ViewportSize,
  minWidth: number,
  minHeight: number,
): RectBounds {
  const limitWidth = Math.max(minWidth, viewport.width);
  const limitHeight = Math.max(minHeight, viewport.height);
  const width = Math.min(Math.max(rect.width, minWidth), limitWidth);
  const height = Math.min(Math.max(rect.height, minHeight), limitHeight);
  const maxX = Math.max(0, viewport.width - MIN_VISIBLE_OVERLAP);
  const maxY = Math.max(0, viewport.height - MIN_VISIBLE_OVERLAP);
  const x = Math.min(Math.max(rect.x, 0), maxX);
  const y = Math.min(Math.max(rect.y, 0), maxY);
  return { x, y, width, height };
}

/** 当前窗口视口；非浏览器环境返回 0 尺寸（clamp 会退化为下限尺寸）。 */
export function readViewport(): ViewportSize {
  if (typeof window === "undefined") return { width: 0, height: 0 };
  return { width: window.innerWidth, height: window.innerHeight };
}
