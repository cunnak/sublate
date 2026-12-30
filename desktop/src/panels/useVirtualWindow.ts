/**
 * useVirtualWindow.ts -- Thresholded, dependency-free list windowing hook & pure math.
 * ------------------------------------------------------------------------------------
 * Bypasses virtualization when `count <= 120` or `viewportHeight <= 0` so small/medium
 * transcripts and headless SSR/jsdom tests render 100% of rows identically. For larger
 * lists (`count > 120`), renders `[start, end)` plus overscan and pinned active/editing
 * indices while conserving total scroll height via pixel spacers.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject, type UIEvent } from "react";

export const DEFAULT_VIRTUAL_THRESHOLD = 120;
export const DEFAULT_VIRTUAL_OVERSCAN = 24;

const useIsomorphicLayoutEffect = typeof window !== "undefined" && typeof document !== "undefined" ? useLayoutEffect : useEffect;

export interface VirtualWindowInput {
  count: number;
  scrollTop: number;
  viewportHeight: number;
  rowHeight: number;
  overscan?: number;
  threshold?: number;
  pinnedIndices?: readonly number[];
}

export interface VirtualWindowRange {
  start: number;
  end: number;
  indices: number[];
  runs: VirtualWindowRun[];
  topPad: number;
  bottomPad: number;
  totalHeight: number;
  virtualized: boolean;
}

/** One contiguous visible row run placed at its true offset in the full list. */
export interface VirtualWindowRun {
  start: number;
  end: number;
  top: number;
  spacerBefore: number;
}

/** Pure virtual window calculator with height conservation across pinned offscreen rows. */
export function computeVirtualWindow(input: VirtualWindowInput): VirtualWindowRange {
  const count = Math.max(0, Math.floor(Number.isFinite(input.count) ? input.count : 0));
  const rowHeight = Number.isFinite(input.rowHeight) && input.rowHeight > 0 ? input.rowHeight : 0;
  const viewportHeight = Number.isFinite(input.viewportHeight) ? input.viewportHeight : 0;
  const threshold = input.threshold !== undefined && Number.isFinite(input.threshold) && input.threshold >= 0
    ? Math.floor(input.threshold)
    : DEFAULT_VIRTUAL_THRESHOLD;
  const overscan = input.overscan !== undefined && Number.isFinite(input.overscan) && input.overscan >= 0
    ? Math.floor(input.overscan)
    : DEFAULT_VIRTUAL_OVERSCAN;
  const totalHeight = count * rowHeight;

  if (count <= threshold || viewportHeight <= 0 || rowHeight <= 0) {
    return {
      start: 0,
      end: count,
      indices: Array.from({ length: count }, (_, idx) => idx),
      runs: count > 0 ? [{ start: 0, end: count, top: 0, spacerBefore: 0 }] : [],
      topPad: 0,
      bottomPad: 0,
      totalHeight,
      virtualized: false,
    };
  }

  const maxScrollTop = Math.max(0, totalHeight - viewportHeight);
  const clampedScrollTop = Math.max(0, Math.min(maxScrollTop, Number.isFinite(input.scrollTop) ? input.scrollTop : 0));
  const firstVisible = Math.floor(clampedScrollTop / rowHeight);
  const visibleRows = Math.max(1, Math.ceil(viewportHeight / rowHeight));
  const start = Math.max(0, firstVisible - overscan);
  const end = Math.min(count, Math.max(start + 1, firstVisible + visibleRows + overscan));

  const leading: number[] = [];
  const trailing: number[] = [];
  if (input.pinnedIndices && input.pinnedIndices.length > 0) {
    const seen = new Set<number>();
    for (const raw of input.pinnedIndices) {
      if (!Number.isFinite(raw)) continue;
      const idx = Math.floor(raw);
      if (idx < 0 || idx >= count || seen.has(idx)) continue;
      seen.add(idx);
      if (idx < start) leading.push(idx);
      else if (idx >= end) trailing.push(idx);
    }
    leading.sort((a, b) => a - b);
    trailing.sort((a, b) => a - b);
  }

  const indices: number[] = [];
  for (const idx of leading) indices.push(idx);
  for (let idx = start; idx < end; idx += 1) indices.push(idx);
  for (const idx of trailing) indices.push(idx);

  const runs: VirtualWindowRun[] = [];
  for (const idx of indices) {
    const last = runs[runs.length - 1];
    if (last && idx === last.end) last.end = idx + 1;
    else runs.push({ start: idx, end: idx + 1, top: idx * rowHeight, spacerBefore: 0 });
  }
  let cursor = 0;
  for (const run of runs) {
    run.spacerBefore = Math.max(0, run.top - cursor);
    cursor = run.end * rowHeight;
  }

  return {
    start,
    end,
    indices,
    runs,
    topPad: runs.length > 0 ? runs[0].spacerBefore : 0,
    bottomPad: Math.max(0, totalHeight - cursor),
    totalHeight,
    virtualized: true,
  };
}

export interface ScrollToIndexInput {
  index: number;
  count: number;
  rowHeight: number;
  scrollTop: number;
  viewportHeight: number;
  headerOffset?: number;
}

/** Returns minimal target `scrollTop` to reveal `index`, or `null` when already visible. */
export function computeScrollTopForIndex(input: ScrollToIndexInput): number | null {
  const count = Math.max(0, Math.floor(Number.isFinite(input.count) ? input.count : 0));
  const index = Math.floor(Number.isFinite(input.index) ? input.index : -1);
  if (index < 0 || index >= count || !(input.rowHeight > 0) || !(input.viewportHeight > 0)) return null;

  const header = Math.max(0, Number.isFinite(input.headerOffset) ? (input.headerOffset ?? 0) : 0);
  const usableHeight = Math.max(input.rowHeight, input.viewportHeight - header);
  const currentTop = Math.max(0, Number.isFinite(input.scrollTop) ? input.scrollTop : 0);
  const rowTop = index * input.rowHeight;
  const rowBottom = rowTop + input.rowHeight;
  const maxScroll = Math.max(0, header + count * input.rowHeight - input.viewportHeight);

  if (rowTop < currentTop) return Math.max(0, Math.min(maxScroll, rowTop));
  if (rowBottom > currentTop + usableHeight) return Math.max(0, Math.min(maxScroll, rowBottom - usableHeight));
  return null;
}

export interface UseVirtualWindowOptions {
  count: number;
  rowHeight: number;
  overscan?: number;
  threshold?: number;
  headerOffset?: number;
  pinnedIndices?: readonly number[];
  resolveContainer?: () => HTMLElement | null;
}

export interface UseVirtualWindowResult<TElement extends HTMLElement = HTMLElement> extends VirtualWindowRange {
  containerRef: RefObject<TElement | null>;
  onScroll: (event: UIEvent<HTMLElement>) => void;
  scrollToIndex: (index: number, behavior?: ScrollBehavior) => void;
}

export function useVirtualWindow<TElement extends HTMLElement = HTMLElement>(
  options: UseVirtualWindowOptions,
): UseVirtualWindowResult<TElement> {
  const { count, rowHeight, overscan, threshold, headerOffset, pinnedIndices, resolveContainer } = options;
  const containerRef = useRef<TElement | null>(null);
  const [scrollTop, setScrollTop] = useState<number>(0);
  const [viewportHeight, setViewportHeight] = useState<number>(0);

  const getContainer = useCallback(
    (): HTMLElement | null => (resolveContainer ? resolveContainer() : containerRef.current),
    [resolveContainer],
  );

  const onScroll = useCallback((event: UIEvent<HTMLElement>): void => {
    const nextTop = event.currentTarget.scrollTop;
    const nextHeight = event.currentTarget.clientHeight;
    setScrollTop((prev) => (prev === nextTop ? prev : nextTop));
    if (nextHeight > 0) setViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight));
  }, []);

  const hasItems = count > 0;
  useIsomorphicLayoutEffect(() => {
    const element = getContainer();
    if (!element) return undefined;
    const sync = (): void => {
      const nextHeight = element.clientHeight;
      const nextTop = element.scrollTop;
      setViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight));
      setScrollTop((prev) => (prev === nextTop ? prev : nextTop));
    };
    sync();
    const handleScroll = (): void => {
      const nextTop = element.scrollTop;
      setScrollTop((prev) => (prev === nextTop ? prev : nextTop));
    };
    element.addEventListener("scroll", handleScroll, { passive: true });
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => {
        const nextHeight = element.clientHeight;
        setViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight));
      });
      observer.observe(element);
    }
    return () => {
      element.removeEventListener("scroll", handleScroll);
      observer?.disconnect();
    };
  }, [getContainer, hasItems]);

  const scrollToIndex = useCallback(
    (index: number, behavior: ScrollBehavior = "auto"): void => {
      const element = getContainer();
      if (!element) return;
      const nextTop = computeScrollTopForIndex({
        index, count, rowHeight, scrollTop: element.scrollTop, viewportHeight: element.clientHeight, headerOffset,
      });
      if (nextTop === null) return;
      setScrollTop(nextTop);
      if (typeof element.scrollTo === "function") element.scrollTo({ top: nextTop, behavior });
      else element.scrollTop = nextTop;
    },
    [count, getContainer, headerOffset, rowHeight],
  );

  const range = useMemo(
    () => computeVirtualWindow({ count, scrollTop, viewportHeight, rowHeight, overscan, threshold, pinnedIndices }),
    [count, overscan, pinnedIndices, rowHeight, scrollTop, threshold, viewportHeight],
  );

  return { ...range, containerRef, onScroll, scrollToIndex };
}
