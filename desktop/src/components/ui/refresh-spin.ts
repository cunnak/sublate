/**
 * refresh-spin.ts —— 刷新图标「点击后至少转满一圈」的纯逻辑核。
 * ---------------------------------------------------------------------------
 * 刻意不依赖 React 与 DOM：计时器、时钟与「是否减少动态效果」全部由调用方注入，
 * 所以这套时序可以在 Node 里直接单测。React 包装见 `useRefreshSpin.ts`。
 *
 * 契约：
 *   · 点击即开始旋转；动作同步返回时也要转满 `REFRESH_SPIN_MIN_MS`（一圈）；
 *   · 动作返回 Promise 时，等它 settle 之后再停 —— 请求慢就一直转，不会卡死；
 *   · 减少动态效果（系统偏好 / `data-motion="reduced"` / `data-reduce-motion`）下不强制旋转；
 *   · `dispose()` 清掉所有在飞 timer，卸载后不再回调 `setSpinning`。
 */

/** 一圈的时长：既是动画周期，也是「至少转多久」的下限。 */
export const REFRESH_SPIN_MIN_MS = 500;

/** 旋转期间挂到图标上的类名（关键帧定义在 business-pages.css）。 */
export const REFRESH_SPIN_CLASS = "wb-refresh-spin";

/** 距离转满一圈还差多少毫秒；已经超时则为 0。时钟回拨按「还没转」处理。 */
export function remainingSpinMs(startedAt: number, now: number, minMs: number = REFRESH_SPIN_MIN_MS): number {
  const elapsed = now - startedAt;
  if (!Number.isFinite(elapsed) || elapsed < 0) return minMs;
  return Math.max(0, minMs - elapsed);
}

export interface MotionEnv {
  /** `matchMedia` 替身；缺省读真实 `window.matchMedia`。 */
  matches?: (query: string) => boolean;
  /** `<html>` 的 dataset 替身；缺省读真实 `document.documentElement.dataset`。 */
  rootDataset?: Record<string, string | undefined>;
}

/**
 * 是否处于「减少动态效果」：系统偏好与两个手动开关任一命中即为真。
 * 三条腿都查，是因为 `business-pages.css` 守的是 `data-motion="reduced"`、
 * `motion.css` 守的是 `data-reduce-motion="true"`，两处都得尊重。
 */
export function prefersReducedMotion(env: MotionEnv = {}): boolean {
  const matches = env.matches
    ?? ((query: string): boolean => (
      typeof window !== "undefined"
      && typeof window.matchMedia === "function"
      && window.matchMedia(query).matches
    ));
  const root = env.rootDataset
    ?? (typeof document !== "undefined" && document.documentElement ? document.documentElement.dataset : {});
  if (matches("(prefers-reduced-motion: reduce)")) return true;
  if (root.motion === "reduced") return true;
  if (root.reduceMotion === "true") return true;
  return false;
}

export interface RefreshSpinnerOptions {
  minMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  setSpinning?: (spinning: boolean) => void;
  isReducedMotion?: () => boolean;
}

export interface RefreshSpinner {
  /** 开始转并执行动作；动作同步抛错时先把旋转收尾，再把错误原样抛回去。 */
  trigger: (action?: () => unknown) => void;
  dispose: () => void;
}

function isThenable(value: unknown): value is Promise<unknown> {
  return Boolean(value) && typeof (value as { then?: unknown }).then === "function";
}

export function createRefreshSpinner(options: RefreshSpinnerOptions = {}): RefreshSpinner {
  const minMs = options.minMs ?? REFRESH_SPIN_MIN_MS;
  const now = options.now ?? ((): number => Date.now());
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const setSpinning = options.setSpinning ?? ((): void => undefined);
  const isReducedMotion = options.isReducedMotion ?? ((): boolean => false);

  const timers = new Set<unknown>();
  let disposed = false;

  const stopAfter = (delay: number): void => {
    const handle = setTimer(() => {
      timers.delete(handle);
      if (!disposed) setSpinning(false);
    }, delay);
    timers.add(handle);
  };

  return {
    trigger(action?: () => unknown): void {
      if (disposed) return;
      // 减少动态效果：不强制旋转，但动作照跑，否则「点了没反应」。
      if (isReducedMotion()) {
        action?.();
        return;
      }
      const startedAt = now();
      setSpinning(true);
      const settle = (): void => {
        if (disposed) return;
        stopAfter(remainingSpinMs(startedAt, now(), minMs));
      };
      let result: unknown;
      try {
        result = action?.();
      } catch (caught) {
        settle();
        throw caught;
      }
      if (isThenable(result)) {
        void result.then(settle, settle);
      } else {
        settle();
      }
    },
    dispose(): void {
      disposed = true;
      for (const handle of timers) clearTimer(handle);
      timers.clear();
    },
  };
}
