/** Pure ruler label formatting and non-overlap layout for TimelinePanel. */

export function formatRulerLabel(timeSeconds: number, stepSeconds = 1): string {
  const safe = Number.isFinite(timeSeconds) ? Math.max(0, timeSeconds) : 0;
  const useTenths = Number.isFinite(stepSeconds) && stepSeconds < 1;
  const totalTenths = useTenths ? Math.round(safe * 10) : Math.round(safe) * 10;
  const totalSeconds = Math.floor(totalTenths / 10);
  const tenths = totalTenths % 10;
  const secs = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  const pad = (value: number, width: number): string => String(value).padStart(width, "0");
  const base =
    hours > 0
      ? pad(hours, 2) + ":" + pad(minutes, 2) + ":" + pad(secs, 2)
      : pad(minutes, 2) + ":" + pad(secs, 2);
  return useTenths ? base + "." + String(tenths) : base;
}

export interface RulerLabelPlacement {
  draw: boolean;
  alignRight: boolean;
  leftX: number;
  nextLastRightX: number;
}

export function placeRulerLabel(
  tickX: number,
  labelWidth: number,
  canvasWidth: number,
  lastLabelRightX: number,
  options?: { minGap?: number; offset?: number },
): RulerLabelPlacement {
  const minGap = options?.minGap ?? 8;
  const offset = options?.offset ?? 4;
  const preferredLeft = tickX + offset;
  if (preferredLeft + labelWidth <= canvasWidth - 2) {
    const gapOk = preferredLeft - lastLabelRightX >= minGap;
    return {
      draw: gapOk,
      alignRight: false,
      leftX: preferredLeft,
      nextLastRightX: gapOk ? preferredLeft + labelWidth : lastLabelRightX,
    };
  }
  const rightX = Math.min(canvasWidth - 2, Math.max(labelWidth + 2, tickX));
  const leftX = rightX - labelWidth;
  const gapOk = leftX - lastLabelRightX >= minGap;
  return {
    draw: gapOk,
    alignRight: true,
    leftX: rightX,
    nextLastRightX: gapOk ? rightX : lastLabelRightX,
  };
}

export function shouldDrawRulerLabel(
  labelLeftX: number,
  _labelWidth: number,
  lastLabelRightX: number,
  minGap = 8,
): boolean {
  return labelLeftX - lastLabelRightX >= minGap;
}
