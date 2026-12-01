/**
 * 断屏坐标回笼的单一算法源（D12 §12.3）。
 *
 * 纯函数模块：**禁止 import "electron"**。主进程（Clean Feed 副屏 / Popout 副窗）
 * 与离线自检脚本共用这一份实现，杜绝两套逻辑。显示器枚举、窗口生命周期、
 * 任何颜色都不属于这里。
 */
import { WB_MIN_VISIBLE_OVERLAP as WB_CONTRACT_MIN_VISIBLE_OVERLAP } from "../../shared/ipc-contract";

/** 与任一显示器工作区至少有 64×64 交集才算「可见」（D12 §12.1 / §12.3）。 */
export const WB_MIN_VISIBLE_OVERLAP = 64;

/** 回笼时窗口尺寸下限，沿用 M2 Clean Feed 的 320×240。 */
export const WB_CLAMP_MIN_WIDTH = 320;
export const WB_CLAMP_MIN_HEIGHT = 240;

// 契约侧与本模块的同名常量必须同值：任一边被改而另一边没跟，这两行直接编译失败。
const _contractOverlapCheck: 64 = WB_CONTRACT_MIN_VISIBLE_OVERLAP;
const _localOverlapCheck: typeof WB_CONTRACT_MIN_VISIBLE_OVERLAP = WB_MIN_VISIBLE_OVERLAP;
void _contractOverlapCheck;
void _localOverlapCheck;

/** Electron Display.workArea 的纯数据投影（本模块不 import electron）。 */
export interface WorkAreaLike {
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RectBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ClampBoundsResult {
  bounds: RectBounds;
  displayId: number;
  moved: boolean;
}

/**
 * 两个矩形是否有至少 minimum × minimum 的交集。
 * 与 M2 clean-feed.ts 原实现逐字等价（含默认值 64）。
 */
export function rectsOverlapAtLeast(
  a: RectBounds,
  b: RectBounds,
  minimum: number = WB_MIN_VISIBLE_OVERLAP,
): boolean {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width >= minimum && height >= minimum;
}

/**
 * 恢复坐标前检查与在线显示器工作区至少 64×64 交集；
 * 不满足则居中回笼主屏，并把窗口尺寸压进主屏工作区（宽 ≥320、高 ≥240）。
 * workAreas 为空时安全返回原 bounds / displayId -1 / moved:false，不抛。
 */
export function clampBoundsToWorkArea(
  bounds: RectBounds,
  workAreas: WorkAreaLike[],
  primaryId?: number,
): ClampBoundsResult {
  if (workAreas.length === 0) {
    return { bounds, displayId: -1, moved: false };
  }
  const visible = workAreas.find((area) => rectsOverlapAtLeast(bounds, area));
  if (visible) {
    return { bounds, displayId: visible.id, moved: false };
  }
  const primary = workAreas.find((area) => area.id === primaryId) ?? workAreas[0];
  const width = Math.min(Math.max(WB_CLAMP_MIN_WIDTH, bounds.width), primary.width);
  const height = Math.min(Math.max(WB_CLAMP_MIN_HEIGHT, bounds.height), primary.height);
  return {
    bounds: {
      x: primary.x + Math.round((primary.width - width) / 2),
      y: primary.y + Math.round((primary.height - height) / 2),
      width,
      height,
    },
    displayId: primary.id,
    moved: true,
  };
}
