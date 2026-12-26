/**
 * use-flip-reorder.ts —— 零依赖 FLIP 物理微弹拖拽重排 Hook。
 * ---------------------------------------------------------------------------
 * 纯 Pointer Events + FLIP + CSS linear() 弹簧，无第三方依赖、SSR 安全。
 * 复用 `./refresh-spin` 的 `prefersReducedMotion`。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";

import { prefersReducedMotion } from "./refresh-spin";

export interface FlipReorderValidation {
  ok: boolean;
  reason?: string;
}

export interface ActiveFlipDrag {
  id: string;
  index: number;
  invalidSlot: number | null;
  invalid: boolean;
  cardLeft: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface UseFlipReorderOptions<T> {
  items: readonly T[];
  getId: (item: T, index: number) => string;
  onReorder: (nextItems: T[], fromIndex: number, toIndex: number) => void;
  validateMove?: (candidate: T[], fromIndex: number, toIndex: number) => FlipReorderValidation;
  onInvalidFeedback?: (reason: string | null, attemptSlot: number | null) => void;
  scrollContainerRef?: RefObject<HTMLElement | null>;
  ignoreSelector?: string;
  handleSelector?: string;
  disabled?: boolean;
  onDragStart?: (id: string, index: number) => void;
  onRevert?: (preDragItems: T[]) => void;
  onDragEnd?: (id: string, info: { committed: boolean; hadInvalid: boolean }) => void;
}

export interface UseFlipReorderReturn {
  registerItem: (id: string, el: HTMLElement | null) => void;
  onItemPointerDown: (event: ReactPointerEvent<HTMLElement>, index: number, id: string) => void;
  prepareFlip: (skipId?: string | null) => void;
  drag: ActiveFlipDrag | null;
  shakingId: string | null;
  cancelDrag: () => void;
}

const DRAG_THRESHOLD_PX = 4;
const AUTO_SCROLL_EDGE_PX = 48;
const AUTO_SCROLL_MAX_PX = 14;
const SHAKE_CLEAR_MS = 260;

/** 纯函数：返回移动元素后的新数组，不修改原数组。 */
export function moveArrayItem<T>(items: readonly T[], fromIndex: number, toIndex: number): T[] {
  if (
    items.length === 0
    || fromIndex < 0
    || fromIndex >= items.length
    || toIndex < 0
    || toIndex >= items.length
    || fromIndex === toIndex
  ) {
    return items.slice();
  }
  const copy = items.slice();
  const [moved] = copy.splice(fromIndex, 1);
  copy.splice(toIndex, 0, moved);
  return copy;
}

/** 纯函数：根据拖拽中心 Y 与各元素 rect 计算目标槽位索引。 */
export function computeReorderTargetIndex(
  dragCenterY: number,
  currentIndex: number,
  rects: readonly { top: number; height: number }[],
): number {
  if (rects.length === 0 || currentIndex < 0 || currentIndex >= rects.length) {
    return currentIndex;
  }
  let desiredIndex = currentIndex;
  for (let i = 0; i < rects.length; i += 1) {
    const r = rects[i];
    const mid = r.top + r.height / 2;
    if (i < currentIndex && dragCenterY < mid) {
      desiredIndex = i;
      break;
    }
    if (i > currentIndex && dragCenterY > mid) {
      desiredIndex = i;
    }
  }
  return desiredIndex;
}

/** 纯函数：解析 CSS 时长（同时支持 `260ms` 与 Vite/LightningCSS 压缩后的 `.26s` / `0.26s`）。 */
export function parseCssDurationMs(raw: string, fallbackMs: number): number {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return fallbackMs;
  const parsed = Number.parseFloat(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallbackMs;
  if (trimmed.endsWith("ms")) return parsed;
  if (trimmed.endsWith("s")) return parsed * 1000;
  return parsed;
}

function readSpringCss(): { dur: string; durMs: number; ease: string } {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return { dur: "260ms", durMs: 260, ease: "cubic-bezier(0.22, 1, 0.36, 1)" };
  }
  const styles = window.getComputedStyle(document.documentElement);
  const dur = styles.getPropertyValue("--motion-spring-dur").trim() || "260ms";
  const durMs = parseCssDurationMs(dur, 260);
  const ease = styles.getPropertyValue("--motion-spring-ease").trim() || "cubic-bezier(0.22, 1, 0.36, 1)";
  return { dur, durMs, ease };
}

interface PendingFlipSnapshot {
  rects: Map<string, DOMRect>;
  skipId: string | null;
}

export function useFlipReorder<T>(options: UseFlipReorderOptions<T>): UseFlipReorderReturn {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const elementsRef = useRef<Map<string, HTMLElement>>(new Map());
  const pendingFlipRef = useRef<PendingFlipSnapshot | null>(null);
  const flipCleanupRef = useRef<Map<HTMLElement, () => void>>(new Map());
  const cleanupDragRef = useRef<((restoreItems?: boolean) => void) | null>(null);
  const shakeTimerRef = useRef<number | null>(null);
  const landTimerRef = useRef<number | null>(null);
  const ghostRef = useRef<HTMLElement | null>(null);

  const [drag, setDrag] = useState<ActiveFlipDrag | null>(null);
  const [shakingId, setShakingId] = useState<string | null>(null);

  const registerItem = useCallback((id: string, el: HTMLElement | null): void => {
    if (el) {
      elementsRef.current.set(id, el);
    } else {
      elementsRef.current.delete(id);
    }
  }, []);

  const prepareFlip = useCallback((skipId: string | null = null): void => {
    if (typeof window === "undefined") return;
    const rects = new Map<string, DOMRect>();
    elementsRef.current.forEach((el, id) => {
      if (el.isConnected) {
        rects.set(id, el.getBoundingClientRect());
      }
    });
    pendingFlipRef.current = { rects, skipId };
  }, []);

  useLayoutEffect(() => {
    const snapshot = pendingFlipRef.current;
    if (!snapshot) return;
    pendingFlipRef.current = null;

    if (typeof window === "undefined" || prefersReducedMotion()) return;
    const { dur, durMs, ease } = readSpringCss();
    const moved: HTMLElement[] = [];

    elementsRef.current.forEach((el, id) => {
      if (!el.isConnected || id === snapshot.skipId) return;
      const prevCleanup = flipCleanupRef.current.get(el);
      if (prevCleanup) {
        prevCleanup();
        flipCleanupRef.current.delete(el);
      }
      const first = snapshot.rects.get(id);
      if (!first) {
        if (typeof el.animate === "function") {
          el.animate(
            [
              { opacity: 0, transform: "translateY(-8px) scale(0.98)" },
              { opacity: 1, transform: "translateY(0) scale(1)" },
            ],
            { duration: 220, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
          );
        }
        return;
      }
      const last = el.getBoundingClientRect();
      const dy = first.top - last.top;
      if (Math.abs(dy) < 0.5) return;
      el.style.transition = "none";
      el.style.transform = `translate3d(0, ${dy}px, 0)`;
      moved.push(el);
    });

    if (moved.length === 0) return;
    // 强制一次 reflow 让初始位移生效
    void moved[0].offsetHeight;
    const cleanupDelay = durMs + 50;
    for (const el of moved) {
      el.style.transition = `transform ${dur} ${ease}`;
      el.style.transform = "translate3d(0, 0, 0)";
      let timerId: number | null = null;
      const dispose = (): void => {
        el.removeEventListener("transitionend", onEnd);
        if (timerId !== null) {
          window.clearTimeout(timerId);
          timerId = null;
        }
        flipCleanupRef.current.delete(el);
      };
      const clearInline = (): void => {
        dispose();
        if (el.style.transform === "translate3d(0, 0, 0)" || el.style.transform === "translate3d(0px, 0px, 0px)") {
          el.style.transform = "";
          el.style.transition = "";
        }
      };
      const onEnd = (ev: TransitionEvent): void => {
        if (ev.target === el && ev.propertyName === "transform") clearInline();
      };
      el.addEventListener("transitionend", onEnd);
      timerId = window.setTimeout(clearInline, cleanupDelay);
      flipCleanupRef.current.set(el, dispose);
    }
  }, [options.items]);

  const cancelDrag = useCallback((): void => {
    if (cleanupDragRef.current) {
      cleanupDragRef.current(false);
    }
  }, []);

  useEffect(() => {
    return () => {
      if (cleanupDragRef.current) {
        cleanupDragRef.current(false);
      }
      flipCleanupRef.current.forEach((dispose) => dispose());
      flipCleanupRef.current.clear();
      if (landTimerRef.current !== null) {
        window.clearTimeout(landTimerRef.current);
        landTimerRef.current = null;
      }
      if (shakeTimerRef.current !== null) {
        window.clearTimeout(shakeTimerRef.current);
        shakeTimerRef.current = null;
      }
      if (ghostRef.current) {
        ghostRef.current.remove();
        ghostRef.current = null;
      }
    };
  }, []);

  const onItemPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>, index: number, id: string): void => {
      const opts = optionsRef.current;
      if (opts.disabled || event.button !== 0 || typeof window === "undefined" || typeof document === "undefined") {
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      const onHandle = Boolean(opts.handleSelector && target && target.closest(opts.handleSelector));
      if (!onHandle && opts.ignoreSelector && target && target.closest(opts.ignoreSelector)) {
        return;
      }

      const card = elementsRef.current.get(id) ?? event.currentTarget;
      const rect = card.getBoundingClientRect();
      const pointerId = event.pointerId;
      const startX = event.clientX;
      const startY = event.clientY;
      const offsetY = startY - rect.top;
      const preDragItems = opts.items.slice();
      const startIndex = index;

      let started = false;
      let finished = false;
      let committed = false;
      let lastInvalid = false;
      let lastInvalidSlot: number | null = null;
      let lastPointerY = startY;
      let rafId: number | null = null;
      let ghost: HTMLElement | null = null;

      if (landTimerRef.current !== null) {
        window.clearTimeout(landTimerRef.current);
        landTimerRef.current = null;
      }
      if (ghostRef.current) {
        ghostRef.current.remove();
        ghostRef.current = null;
      }

      const stopAutoScroll = (): void => {
        if (rafId !== null) {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
      };

      const evaluatePosition = (clientY: number): void => {
        const curOpts = optionsRef.current;
        const curItems = curOpts.items;
        const currentIdx = curItems.findIndex((item, i) => curOpts.getId(item, i) === id);
        if (currentIdx < 0) return;

        const targetTop = clientY - offsetY;
        const translateY = targetTop - rect.top;
        if (ghost) {
          ghost.style.transform = `translate3d(0, ${translateY}px, 0) scale(1.015)`;
        }

        const dragCenterY = targetTop + rect.height / 2;
        const itemRects = curItems.map((item, i) => {
          const el = elementsRef.current.get(curOpts.getId(item, i));
          if (el && el.isConnected) {
            const r = el.getBoundingClientRect();
            return { top: r.top, height: r.height };
          }
          return { top: rect.top, height: rect.height };
        });

        const desiredIdx = computeReorderTargetIndex(dragCenterY, currentIdx, itemRects);

        if (desiredIdx !== currentIdx) {
          const candidate = moveArrayItem(curItems, currentIdx, desiredIdx);
          const check = curOpts.validateMove
            ? curOpts.validateMove(candidate, currentIdx, desiredIdx)
            : { ok: true };

          if (check.ok) {
            if (lastInvalid || lastInvalidSlot !== null) {
              lastInvalid = false;
              lastInvalidSlot = null;
              if (ghost) ghost.dataset.invalid = "false";
              curOpts.onInvalidFeedback?.(null, null);
            }
            committed = true;
            prepareFlip(id);
            curOpts.onReorder(candidate, currentIdx, desiredIdx);
            setDrag({
              id,
              index: desiredIdx,
              invalidSlot: null,
              invalid: false,
              cardLeft: rect.left,
              x: rect.left,
              y: targetTop,
              width: rect.width,
              height: rect.height,
            });
          } else {
            const blockedSlot = desiredIdx > currentIdx ? desiredIdx + 1 : desiredIdx;
            if (ghost) ghost.dataset.invalid = "true";
            if (!lastInvalid || lastInvalidSlot !== blockedSlot) {
              lastInvalid = true;
              lastInvalidSlot = blockedSlot;
              curOpts.onInvalidFeedback?.(check.reason ?? null, blockedSlot);
              setDrag({
                id,
                index: currentIdx,
                invalidSlot: blockedSlot,
                invalid: true,
                cardLeft: rect.left,
                x: rect.left,
                y: targetTop,
                width: rect.width,
                height: rect.height,
              });
            }
          }
        } else if (lastInvalid || lastInvalidSlot !== null) {
          lastInvalid = false;
          lastInvalidSlot = null;
          if (ghost) ghost.dataset.invalid = "false";
          curOpts.onInvalidFeedback?.(null, null);
          setDrag({
            id,
            index: currentIdx,
            invalidSlot: null,
            invalid: false,
            cardLeft: rect.left,
            x: rect.left,
            y: targetTop,
            width: rect.width,
            height: rect.height,
          });
        }
      };

      const tickAutoScroll = (): void => {
        if (!started || finished) return;
        const scroller = optionsRef.current.scrollContainerRef?.current;
        if (scroller) {
          const sRect = scroller.getBoundingClientRect();
          let delta = 0;
          if (lastPointerY < sRect.top + AUTO_SCROLL_EDGE_PX) {
            const ratio = Math.min(1, Math.max(0, (sRect.top + AUTO_SCROLL_EDGE_PX - lastPointerY) / AUTO_SCROLL_EDGE_PX));
            delta = -Math.ceil(ratio * AUTO_SCROLL_MAX_PX);
          } else if (lastPointerY > sRect.bottom - AUTO_SCROLL_EDGE_PX) {
            const ratio = Math.min(1, Math.max(0, (lastPointerY - (sRect.bottom - AUTO_SCROLL_EDGE_PX)) / AUTO_SCROLL_EDGE_PX));
            delta = Math.ceil(ratio * AUTO_SCROLL_MAX_PX);
          }
          if (delta !== 0) {
            const prevTop = scroller.scrollTop;
            scroller.scrollTop += delta;
            if (scroller.scrollTop !== prevTop) {
              evaluatePosition(lastPointerY);
            }
          }
        }
        rafId = window.requestAnimationFrame(tickAutoScroll);
      };

      const removeListeners = (): void => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("keydown", onKeyDown, true);
        stopAutoScroll();
      };

      const startDrag = (): void => {
        started = true;
        const curOpts = optionsRef.current;
        ghost = card.cloneNode(true) as HTMLElement;
        ghost.removeAttribute("data-flip-placeholder");
        ghost.removeAttribute("data-manual");
        ghost.removeAttribute("data-dragging");
        ghost.removeAttribute("data-selected");
        ghost.classList.add("wb-flip-floating");
        ghost.style.left = `${rect.left}px`;
        ghost.style.top = `${rect.top}px`;
        ghost.style.width = `${rect.width}px`;
        ghost.style.height = `${rect.height}px`;
        ghost.style.transform = "translate3d(0, 0, 0) scale(1.015)";
        document.body.appendChild(ghost);
        ghostRef.current = ghost;

        curOpts.onInvalidFeedback?.(null, null);
        curOpts.onDragStart?.(id, startIndex);
        setDrag({
          id,
          index: startIndex,
          invalidSlot: null,
          invalid: false,
          cardLeft: rect.left,
          x: rect.left,
          y: rect.top,
          width: rect.width,
          height: rect.height,
        });
        rafId = window.requestAnimationFrame(tickAutoScroll);
      };

      const cancelAndRevert = (restoreItems = true): void => {
        if (finished) return;
        finished = true;
        removeListeners();
        cleanupDragRef.current = null;
        if (ghost) {
          ghost.remove();
          ghost = null;
          ghostRef.current = null;
        }
        if (started) {
          const curOpts = optionsRef.current;
          if (committed && restoreItems) {
            const currentIdx = curOpts.items.findIndex((item, i) => curOpts.getId(item, i) === id);
            prepareFlip(null);
            if (curOpts.onRevert) {
              curOpts.onRevert(preDragItems);
            } else {
              curOpts.onReorder(preDragItems, currentIdx >= 0 ? currentIdx : startIndex, startIndex);
            }
          }
          curOpts.onInvalidFeedback?.(null, null);
          setDrag(null);
          curOpts.onDragEnd?.(id, { committed: false, hadInvalid: lastInvalid });
        }
      };

      const onMove = (moveEvent: PointerEvent): void => {
        if (finished || moveEvent.pointerId !== pointerId) return;
        lastPointerY = moveEvent.clientY;
        const dxTotal = moveEvent.clientX - startX;
        const dyTotal = moveEvent.clientY - startY;
        if (!started) {
          if (Math.hypot(dxTotal, dyTotal) < DRAG_THRESHOLD_PX) return;
          startDrag();
        }
        moveEvent.preventDefault();
        evaluatePosition(moveEvent.clientY);
      };

      const onUp = (upEvent: PointerEvent): void => {
        if (finished || upEvent.pointerId !== pointerId) return;
        finished = true;
        removeListeners();
        cleanupDragRef.current = null;
        if (!started) return;

        const curOpts = optionsRef.current;
        const placeholderEl = elementsRef.current.get(id);
        const targetRect = placeholderEl && placeholderEl.isConnected
          ? placeholderEl.getBoundingClientRect()
          : rect;
        const landDy = targetRect.top - rect.top;
        const activeGhost = ghost;
        ghost = null;

        const rejectedAtDrop = lastInvalid;
        const finalize = (): void => {
          if (activeGhost) {
            activeGhost.remove();
            if (ghostRef.current === activeGhost) {
              ghostRef.current = null;
            }
          }
          landTimerRef.current = null;
          setDrag(null);
          if (rejectedAtDrop && !prefersReducedMotion()) {
            setShakingId(id);
            if (shakeTimerRef.current !== null) {
              window.clearTimeout(shakeTimerRef.current);
            }
            shakeTimerRef.current = window.setTimeout(() => {
              setShakingId((prev) => (prev === id ? null : prev));
              shakeTimerRef.current = null;
            }, SHAKE_CLEAR_MS);
          }
          curOpts.onInvalidFeedback?.(null, null);
          curOpts.onDragEnd?.(id, { committed, hadInvalid: rejectedAtDrop });
        };

        if (!activeGhost || prefersReducedMotion()) {
          finalize();
          return;
        }

        const { dur, durMs, ease } = readSpringCss();
        activeGhost.style.transition = `transform ${dur} ${ease}, box-shadow var(--motion-soft-dur) ease`;
        activeGhost.style.transform = `translate3d(0, ${landDy}px, 0) scale(1)`;
        activeGhost.style.boxShadow = "none";
        landTimerRef.current = window.setTimeout(finalize, durMs);
      };

      const onCancel = (cancelEvent: PointerEvent): void => {
        if (cancelEvent.pointerId !== pointerId) return;
        cancelAndRevert();
      };

      const onKeyDown = (keyEvent: KeyboardEvent): void => {
        if (keyEvent.key === "Escape" && started) {
          keyEvent.preventDefault();
          keyEvent.stopPropagation();
          cancelAndRevert();
        }
      };

      cleanupDragRef.current = cancelAndRevert;
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      window.addEventListener("keydown", onKeyDown, true);
    },
    [prepareFlip],
  );

  return {
    registerItem,
    onItemPointerDown,
    prepareFlip,
    drag,
    shakingId,
    cancelDrag,
  };
}
