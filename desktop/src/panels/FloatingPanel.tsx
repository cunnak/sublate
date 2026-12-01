/**
 * FloatingPanel.tsx —— 主窗内浮动形态（U-01 / D3.2）。
 * 硬约束：最小 560×440；外框尺寸由 props 决定，正文自带滚动，
 * 因此切换任务中心 9 个分类 Tab 时外框 width/height 严格恒定（零坍缩）。
 */
import { useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { ExternalLink, PanelRight, X } from "lucide-react";

import { t } from "../i18n";
import { Icon } from "../components/ui/Icon";
import { PanelBody } from "./PanelBody";
import { PANEL_TITLE_KEYS, type PanelId, type PanelMode } from "./types";

export const FLOAT_MIN_WIDTH = 560;
export const FLOAT_MIN_HEIGHT = 440;

export interface FloatRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type ResizeEdge = "n" | "s" | "e" | "w" | "nw" | "ne" | "sw" | "se";

const EDGES: ResizeEdge[] = ["n", "s", "e", "w", "nw", "ne", "sw", "se"];

/** 八向缩放纯函数：左上向缩放同时移动原点，保证右下角不漂。 */
export function resizeRect(start: FloatRect, edge: ResizeEdge, dx: number, dy: number): FloatRect {
  let x = start.x;
  let y = start.y;
  let width = start.width;
  let height = start.height;
  if (edge.includes("e")) width = Math.max(FLOAT_MIN_WIDTH, start.width + dx);
  if (edge.includes("s")) height = Math.max(FLOAT_MIN_HEIGHT, start.height + dy);
  if (edge.includes("w")) {
    width = Math.max(FLOAT_MIN_WIDTH, start.width - dx);
    x = start.x + (start.width - width);
  }
  if (edge.includes("n")) {
    height = Math.max(FLOAT_MIN_HEIGHT, start.height - dy);
    y = start.y + (start.height - height);
  }
  return { x, y, width, height };
}

/** 拖动纯函数：只平移，不改尺寸。 */
export function moveRect(start: FloatRect, dx: number, dy: number): FloatRect {
  return { x: start.x + dx, y: start.y + dy, width: start.width, height: start.height };
}

interface DragState {
  mode: "move" | ResizeEdge;
  startX: number;
  startY: number;
  origin: FloatRect;
}

export interface FloatingPanelProps {
  panel: PanelId;
  bounds: FloatRect;
  popoutAvailable: boolean;
  onBounds: (bounds: FloatRect) => void;
  onMode: (mode: PanelMode) => void;
}

export function FloatingPanel({
  panel,
  bounds,
  popoutAvailable,
  onBounds,
  onMode,
}: FloatingPanelProps): ReactNode {
  const drag = useRef<DragState | null>(null);
  const [dragging, setDragging] = useState<boolean>(false);

  const begin = (mode: "move" | ResizeEdge) => (event: ReactPointerEvent<HTMLElement>): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    try {
      (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    } catch {
      /* 某些环境下无法捕获指针，拖动仍按坐标增量工作 */
    }
    drag.current = { mode, startX: event.clientX, startY: event.clientY, origin: bounds };
    setDragging(true);
  };

  const onMove = (event: ReactPointerEvent<HTMLElement>): void => {
    const state = drag.current;
    if (!state) return;
    const dx = event.clientX - state.startX;
    const dy = event.clientY - state.startY;
    onBounds(state.mode === "move" ? moveRect(state.origin, dx, dy) : resizeRect(state.origin, state.mode, dx, dy));
  };

  const end = (): void => {
    if (!drag.current) return;
    drag.current = null;
    setDragging(false);
  };

  return (
    <div
      className="wb-float"
      data-testid="wb-float-panel"
      data-panel={panel}
      data-dragging={dragging ? "true" : "false"}
      style={{ left: bounds.x, top: bounds.y, width: bounds.width, height: bounds.height }}
    >
      <header
        className="wb-float__head"
        data-testid="wb-float-head"
        data-dragging={dragging ? "true" : "false"}
        onPointerDown={begin("move")}
        onPointerMove={onMove}
        onPointerUp={end}
        onPointerCancel={end}
      >
        <span className="wb-float__title">{t(PANEL_TITLE_KEYS[panel])}</span>
        <span className="wb-panel__spacer" />
        <span
          className="wb-topbar__actions"
          onPointerDown={(event) => event.stopPropagation()}
        >
          <button
            type="button"
            className="wb-icon-btn"
            aria-label={t("panel.action.dock")}
            title={t("panel.action.dock")}
            data-action="dock"
            onClick={() => onMode("docked")}
          >
            <Icon icon={PanelRight} size={13} />
          </button>
          <button
            type="button"
            className="wb-icon-btn"
            aria-label={t("panel.action.popout")}
            title={t("panel.action.popout")}
            data-action="popout"
            disabled={!popoutAvailable}
            onClick={() => onMode("popout")}
          >
            <Icon icon={ExternalLink} size={13} />
          </button>
          <button
            type="button"
            className="wb-icon-btn"
            aria-label={t("panel.action.dock")}
            title={t("panel.action.dock")}
            data-action="close"
            onClick={() => onMode("docked")}
          >
            <Icon icon={X} size={13} />
          </button>
        </span>
      </header>
      <div className="wb-float__body" data-testid="wb-float-body">
        <PanelBody panel={panel} />
      </div>
      {EDGES.map((edge) => (
        <span
          key={edge}
          className="wb-float__handle"
          data-edge={edge}
          aria-hidden="true"
          onPointerDown={begin(edge)}
          onPointerMove={onMove}
          onPointerUp={end}
          onPointerCancel={end}
        />
      ))}
    </div>
  );
}
