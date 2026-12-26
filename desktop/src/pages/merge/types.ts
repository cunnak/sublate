/**
 * merge/types.ts —— 合并页共用的选项表与取值（Sublate Parity 批次 3 / #1 #7 #14）。
 * ---------------------------------------------------------------------------
 * 只做「后端原始载荷 → 渲染层形状」的纯映射，不碰 window / RPC。
 * 规格文案（label）与警告都是后端中文字面量，按数据原样渲染，不进 i18n。
 */
import { formatMs, pickNumber, pickString, tKey, type Obj } from "../business-shared";

export { tKey };

export const SIZE_OPTIONS = [
  { value: "source", labelKey: "merge.size.source" },
  { value: "1920x1080", labelKey: "merge.size.1080p" },
  { value: "1280x720", labelKey: "merge.size.720p" },
  { value: "1080x1920", labelKey: "merge.size.vertical" },
  { value: "custom", labelKey: "merge.size.custom" },
] as const;

export const FPS_OPTIONS = ["0", "24", "25", "30", "50", "60"] as const;

export const MODE_OPTIONS = [
  { value: "auto", labelKey: "merge.mode.auto" },
  { value: "quick", labelKey: "merge.mode.quick" },
  { value: "precise", labelKey: "merge.mode.precise" },
] as const;

/** 任务状态 → i18n key。合并记录表用，未知状态一律落到 running。 */
export const STATUS_LABELS: Record<string, string> = {
  queued: "merge.status.queued",
  running: "merge.status.running",
  succeeded: "merge.status.succeeded",
  failed: "merge.status.failed",
  canceled: "merge.status.canceled",
};

export function statusLabel(status: unknown): string {
  const raw = typeof status === "string" ? status.trim() : "";
  return STATUS_LABELS[raw] || "merge.status.unknown";
}

export interface SourceRow {
  path: string;
  name: string;
  projectId: string;
  projectTitle: string;
  bytes: number | null;
  durationMs: number | null;
  origin: string;
  exists: boolean;
}

export function toSource(raw: Obj): SourceRow {
  return {
    path: pickString(raw, ["path"]),
    name: pickString(raw, ["name"]),
    projectId: pickString(raw, ["project_id"]),
    projectTitle: pickString(raw, ["project_title"]),
    bytes: pickNumber(raw, ["bytes"]),
    durationMs: pickNumber(raw, ["duration_ms"]),
    origin: pickString(raw, ["origin"]),
    exists: raw.exists !== false,
  };
}

/** 预检里单个片段的真实规格；序列行显示的就是这份，不是猜的。 */
export interface PreflightItem {
  path: string;
  name: string;
  ok: boolean;
  reason: string;
  width: number;
  height: number;
  fps: number;
  codec: string;
  durationMs: number;
  bytes: number | null;
  exists: boolean;
}

export function toPreflightItem(raw: Obj): PreflightItem {
  return {
    path: pickString(raw, ["path"]),
    name: pickString(raw, ["name"]),
    ok: raw.ok !== false,
    reason: pickString(raw, ["reason", "error"]),
    width: pickNumber(raw, ["width"]) ?? 0,
    height: pickNumber(raw, ["height"]) ?? 0,
    fps: pickNumber(raw, ["fps"]) ?? 0,
    codec: pickString(raw, ["codec"]),
    durationMs: pickNumber(raw, ["duration_ms"]) ?? 0,
    bytes: pickNumber(raw, ["bytes"]),
    exists: raw.exists !== false,
  };
}

/** 规格一行字：1920×1080 · 30fps · h264 · 00:12。缺项跳过，全缺返回空串。 */
export function specText(item?: PreflightItem | null): string {
  if (!item) return "";
  const parts: string[] = [];
  if (item.width > 0 && item.height > 0) parts.push(item.width + "×" + item.height);
  if (item.fps > 0) parts.push(Math.round(item.fps) + "fps");
  if (item.codec) parts.push(item.codec);
  if (item.durationMs > 0) parts.push(formatMs(item.durationMs));
  return parts.join(" · ");
}
