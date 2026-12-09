/**
 * library/types.ts —— 素材库页面共用的取值投影与格式化。
 * ---------------------------------------------------------------------------
 * 只做「后端原始载荷 → 渲染层形状」的纯映射，不碰 window / RPC。
 * 归档只认 archived_at（老代码读不存在的 archived 键，永远 false）。
 */
import { formatBytes, formatSeconds, pickNumber, pickString, type Obj } from "../business-shared";

export interface LibraryRow {
  id: string;
  title: string;
  upName: string;
  stage: string;
  durationSec: number | null;
  bytes: number | null;
  rootDir: string;
  sourcePath: string;
  archived: boolean;
  hasTranscript: boolean;
  createdAt: string;
  collection: string;
  sourceKind: string;
  bvid: string;
  thumb: string;
  hasThumb: boolean;
  missing: string[];
  hasProxy: boolean;
}

export function toRow(raw: Obj): LibraryRow {
  const thumb = pickString(raw, ["thumb", "thumb_path", "cover"]);
  const missing = Array.isArray(raw.missing)
    ? raw.missing.map((item) => (typeof item === "string" ? item.trim() : "")).filter((item) => item.length > 0)
    : [];
  return {
    id: pickString(raw, ["id", "project_id"]),
    title: pickString(raw, ["title", "name"]),
    upName: pickString(raw, ["up_name"]),
    stage: pickString(raw, ["stage"]),
    durationSec: pickNumber(raw, ["duration_sec", "duration"]),
    bytes: pickNumber(raw, ["bytes"]),
    rootDir: pickString(raw, ["root_dir", "path"]),
    sourcePath: pickString(raw, ["source_path"]),
    archived: pickString(raw, ["archived_at"]).length > 0,
    hasTranscript: Boolean(raw.has_transcript),
    createdAt: pickString(raw, ["created_at"]),
    collection: pickString(raw, ["collection_title"]),
    sourceKind: pickString(raw, ["source_kind"]),
    bvid: pickString(raw, ["bvid"]),
    thumb,
    hasThumb: Boolean(raw.has_thumb && thumb),
    missing,
    hasProxy: raw.has_proxy === true || pickString(raw, ["proxy_path", "proxy"]).length > 0,
  };
}

export function formatCreatedAt(value: string): string {
  if (!value) return "—";
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toLocaleDateString("zh-CN") : value;
}

/** 列表行的规格摘要：时长 / 大小，两列都要能单独占一格（表格列序锁）。 */
export function sizeText(row: LibraryRow): string {
  return formatBytes(row.bytes);
}

export function durationText(row: LibraryRow): string {
  return formatSeconds(row.durationSec);
}
