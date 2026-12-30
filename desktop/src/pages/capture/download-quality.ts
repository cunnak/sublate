/**
 * download-quality.ts —— download job result → quality notice. Pure read-only helper.
 * Reads the fields surfaced by download_worker/batch_worker (quality_downgraded,
 * source_capped, quality_actual, quality_requested, quality_message).
 */

export type DownloadQualityKind = "downgraded" | "source_capped";

export interface DownloadQualityNotice {
  kind: DownloadQualityKind;
  count: number;
  requested: string;
  actual: string;
  message: string;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function textOf(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value.trim() : "";
}

/** Return the first quality notice in a download batch result, or null when quality is fine. */
export function downloadQualityNoticeOf(result: unknown): DownloadQualityNotice | null {
  const root = recordOf(result);
  if (!root) return null;
  const items = Array.isArray(root.items) ? root.items : [root];
  const rootRequested = textOf(root, "quality");
  let downgraded = 0;
  let capped = 0;
  let requested = "";
  let actual = "";
  let message = "";
  for (const raw of items) {
    const item = recordOf(raw);
    if (!item) continue;
    const isDowngraded = item.quality_downgraded === true;
    const isCapped = item.source_capped === true;
    if (!isDowngraded && !isCapped) continue;
    if (isDowngraded) downgraded += 1;
    else capped += 1;
    if (!requested) requested = textOf(item, "quality_requested") || rootRequested;
    if (!actual) actual = textOf(item, "quality_actual");
    if (!message) message = textOf(item, "quality_message");
  }
  if (downgraded > 0) return { kind: "downgraded", count: downgraded, requested, actual, message };
  if (capped > 0) return { kind: "source_capped", count: capped, requested, actual, message };
  return null;
}
