/**
 * playhead-overlay.ts -- Pure canvas geometry & drawing helpers for TimelinePanel.
 * -------------------------------------------------------------------------------
 * Separates static timeline base-layer rendering (waveform bars, in/out range,
 * multi-range keep/drop bands) from the high-frequency playhead overlay canvas
 * so video `timeupdate` frames only clear and redraw a 1px cursor line instead
 * of re-stroking thousands of waveform bars and ruler text measurements.
 *
 * Color invariant: zero hardcoded color literals; callers supply semantic CSS
 * variable values read via `getComputedStyle(document.documentElement)`.
 */
import type { ClipRange, DroppedRange } from "./multi-range";
import { timeToX, xToTime, type TimelineViewport } from "./viewport-math";

export interface PreparedCanvas {
  context: CanvasRenderingContext2D;
  width: number;
  height: number;
  ratio: number;
}

export interface PlayheadOverlayCoords {
  /** Half-pixel aligned canvas X coordinate (`Math.round(rawX) + 0.5`) for crisp 1px stroke. */
  strokeX: number;
  /** Rounded CSS pixel X coordinate (`Math.round(rawX)`). */
  cssX: number;
  /** True when `strokeX` lies within `[0, width]`. */
  visible: boolean;
}

/** Clamp DPR to `[1, 4]` and resize backing buffer only when physical dimensions change. */
export function prepareStageCanvas(
  canvas: HTMLCanvasElement,
  stageWidth: number,
  stageHeight: number,
  dpr: number,
): PreparedCanvas | null {
  const width = Math.max(1, Math.round(Number.isFinite(stageWidth) ? stageWidth : 0));
  const height = Math.max(1, Math.round(Number.isFinite(stageHeight) ? stageHeight : 0));
  const ratio = Math.max(1, Math.min(4, Number.isFinite(dpr) && dpr > 0 ? dpr : 1));
  const pixelWidth = Math.round(width * ratio);
  const pixelHeight = Math.round(height * ratio);
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
  canvas.style.width = width + "px";
  canvas.style.height = height + "px";

  const context = canvas.getContext("2d");
  if (!context) return null;
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);
  return { context, width, height, ratio };
}

/** Pure playhead X coordinate calculator for both overlay canvas and unit tests. */
export function computePlayheadX(
  viewport: TimelineViewport,
  playheadSec: number,
  stageWidth: number,
): PlayheadOverlayCoords {
  const width = Math.max(1, Math.round(Number.isFinite(stageWidth) ? stageWidth : 0));
  const cssX = Math.round(timeToX(viewport, playheadSec));
  const strokeX = cssX + 0.5;
  const visible = Number.isFinite(strokeX) && strokeX >= 0 && strokeX <= width;
  return { strokeX, cssX, visible };
}

export interface DrawPlayheadOverlayInput {
  viewport: TimelineViewport;
  playhead: number;
  stageWidth: number;
  stageHeight: number;
  dpr: number;
  accentColor: string;
}

/** Clear and draw only the 1px vertical playhead line on the transparent overlay canvas. */
export function drawPlayheadOverlay(
  canvas: HTMLCanvasElement,
  input: DrawPlayheadOverlayInput,
): PlayheadOverlayCoords | null {
  const prepared = prepareStageCanvas(canvas, input.stageWidth, input.stageHeight, input.dpr);
  if (!prepared) return null;
  const coords = computePlayheadX(input.viewport, input.playhead, prepared.width);
  if (coords.visible && input.accentColor) {
    const { context, height } = prepared;
    context.strokeStyle = input.accentColor;
    context.lineWidth = 1;
    context.beginPath();
    context.moveTo(coords.strokeX, 0);
    context.lineTo(coords.strokeX, height);
    context.stroke();
    context.lineWidth = 1;
  }
  return coords;
}

export interface DrawWaveformInput {
  peaks: readonly number[];
  duration: number;
  viewport: TimelineViewport;
  width: number;
  waveTop: number;
  waveHeight: number;
  accentColor: string;
}

/** Draw static audio peak bars across the visible timeline viewport. */
export function drawTimelineWaveform(
  context: CanvasRenderingContext2D,
  input: DrawWaveformInput,
): void {
  const { peaks, duration, viewport, width, waveTop, waveHeight, accentColor } = input;
  if (peaks.length === 0 || duration <= 0 || !accentColor) return;
  const centerY = waveTop + waveHeight / 2;
  const amplitude = (waveHeight / 2) * 0.92;
  context.strokeStyle = accentColor;
  context.globalAlpha = 0.75;
  context.beginPath();
  for (let x = 0; x < width; x += 1) {
    const time = xToTime(viewport, x);
    if (time < 0 || time > duration) continue;
    const index = Math.min(peaks.length - 1, Math.max(0, Math.floor((time / duration) * peaks.length)));
    const value = Math.max(0, Math.min(255, peaks[index])) / 255;
    const barHalf = Math.max(0.5, value * amplitude);
    context.moveTo(x + 0.5, centerY - barHalf);
    context.lineTo(x + 0.5, centerY + barHalf);
  }
  context.stroke();
  context.globalAlpha = 1;
}

export interface DrawInOutInput {
  inPoint: number | null;
  outPoint: number | null;
  duration: number;
  viewport: TimelineViewport;
  width: number;
  rangeTop: number;
  rangeHeight: number;
  washColor: string;
  accentColor: string;
}

/** Draw the in/out selection wash and boundary markers on the base canvas. */
export function drawTimelineInOutRange(
  context: CanvasRenderingContext2D,
  input: DrawInOutInput,
): void {
  const { inPoint, outPoint, duration, viewport, width, rangeTop, rangeHeight, washColor, accentColor } = input;
  if (inPoint === null && outPoint === null) return;
  const startTime = inPoint ?? 0;
  const endTime = outPoint ?? (duration > 0 ? duration : viewport.start + width * viewport.secondsPerPixel);
  const left = Math.max(0, Math.min(width, timeToX(viewport, startTime)));
  const right = Math.max(0, Math.min(width, timeToX(viewport, endTime)));
  if (right <= left) return;
  context.fillStyle = washColor;
  context.fillRect(left, rangeTop, right - left, rangeHeight);
  context.strokeStyle = accentColor;
  context.beginPath();
  context.moveTo(Math.round(left) + 0.5, rangeTop);
  context.lineTo(Math.round(left) + 0.5, rangeTop + rangeHeight);
  context.moveTo(Math.round(right) + 0.5, rangeTop);
  context.lineTo(Math.round(right) + 0.5, rangeTop + rangeHeight);
  context.stroke();
}

export interface DrawSubrangesInput {
  shownRanges: readonly ClipRange[];
  activeIndex: number;
  shownDropped: readonly DroppedRange[];
  viewport: TimelineViewport;
  width: number;
  rangeTop: number;
  rangeHeight: number;
  accentColor: string;
  washColor: string;
  mutedColor: string;
}

/** Draw multi-segment keep ranges and hatched dropped ranges on the base canvas. */
export function drawTimelineSubranges(
  context: CanvasRenderingContext2D,
  input: DrawSubrangesInput,
): void {
  const {
    shownRanges,
    activeIndex,
    shownDropped,
    viewport,
    width,
    rangeTop,
    rangeHeight,
    accentColor,
    washColor,
    mutedColor,
  } = input;

  if (shownRanges.length > 0) {
    for (let index = 0; index < shownRanges.length; index += 1) {
      const row = shownRanges[index];
      const left = Math.max(0, Math.min(width, timeToX(viewport, row.startMs / 1000)));
      const right = Math.max(0, Math.min(width, timeToX(viewport, row.endMs / 1000)));
      if (right <= left) continue;
      const isActive = index === activeIndex;
      context.globalAlpha = isActive ? 0.85 : 0.32;
      context.fillStyle = isActive ? accentColor : washColor;
      context.fillRect(left, rangeTop, right - left, rangeHeight);
      context.globalAlpha = 1;
      context.strokeStyle = accentColor;
      context.lineWidth = isActive ? 2 : 1;
      context.strokeRect(Math.round(left) + 0.5, rangeTop + 0.5, Math.max(1, right - left - 1), rangeHeight - 1);
      context.lineWidth = 1;
    }
  }

  if (shownDropped.length > 0) {
    for (const row of shownDropped) {
      const left = Math.max(0, Math.min(width, timeToX(viewport, row.startMs / 1000)));
      const right = Math.max(0, Math.min(width, timeToX(viewport, row.endMs / 1000)));
      if (right <= left) continue;
      context.globalAlpha = 0.16;
      context.fillStyle = mutedColor;
      context.fillRect(left, rangeTop, right - left, rangeHeight);
      context.globalAlpha = 0.4;
      context.strokeStyle = mutedColor;
      context.beginPath();
      for (let x = left; x < right; x += 6) {
        context.moveTo(x, rangeTop + rangeHeight);
        context.lineTo(Math.min(right, x + 6), rangeTop);
      }
      context.stroke();
      context.globalAlpha = 1;
    }
  }
  context.lineWidth = 1;
  context.globalAlpha = 1;
}
