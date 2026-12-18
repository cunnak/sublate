/**
 * useRefreshSpin.ts —— 全站刷新按钮共享的「至少转满一圈」动效。
 * ---------------------------------------------------------------------------
 * 时序逻辑在 `refresh-spin.ts`（纯函数，可单测）；这里只负责把它接到 React 状态上，
 * 并在卸载时 dispose，清理所有在飞 timer。
 */
import { useCallback, useEffect, useRef, useState } from "react";

import {
  createRefreshSpinner,
  prefersReducedMotion,
  REFRESH_SPIN_CLASS,
  REFRESH_SPIN_MIN_MS,
  type RefreshSpinner,
} from "./refresh-spin";

export interface UseRefreshSpinResult {
  /** 图标此刻是否在转。 */
  spinning: boolean;
  /** 包裹一次刷新动作：点下去就转，动作结束且转满一圈才停。 */
  trigger: (action?: () => unknown) => void;
  /** 旋转期间给图标用的 className；不转时为 undefined。 */
  spinClassName: string | undefined;
}

export function useRefreshSpin(minMs: number = REFRESH_SPIN_MIN_MS): UseRefreshSpinResult {
  const [spinning, setSpinning] = useState<boolean>(false);
  const spinnerRef = useRef<RefreshSpinner | null>(null);

  /** 懒建：卸载后 ref 被清空，下次点击要能重新拿到一个活的 spinner。 */
  const ensure = useCallback((): RefreshSpinner => {
    if (!spinnerRef.current) {
      spinnerRef.current = createRefreshSpinner({
        minMs,
        setSpinning,
        setTimer: (fn: () => void, ms: number): unknown => window.setTimeout(fn, ms),
        clearTimer: (handle: unknown): void => window.clearTimeout(handle as number),
        isReducedMotion: (): boolean => prefersReducedMotion(),
      });
    }
    return spinnerRef.current;
  }, [minMs]);

  useEffect(() => () => {
    spinnerRef.current?.dispose();
    spinnerRef.current = null;
  }, []);

  const trigger = useCallback((action?: () => unknown): void => {
    ensure().trigger(action);
  }, [ensure]);

  return { spinning, trigger, spinClassName: spinning ? REFRESH_SPIN_CLASS : undefined };
}
