/**
 * pages/clip/clip-logic.ts —— 切片台（#15 / #16）的纯函数层。
 * ---------------------------------------------------------------------------
 * 只做载荷投影与格式化：不发 RPC、不碰 React、不写文案。
 * 需要给用户看的字一律吐 I18nKey，渲染层自己 t()。
 *
 * 后端契约真源在 video_workbench/app/service.py：
 *   clip_candidates / clip_exports / clip_focus / clip_copy / clip_cover。
 * 这里只做"字段可能缺"的收敛，缺字段一律给安全默认值，绝不抛。
 */
import type { I18nKey } from "../../i18n";
import { asRecord, asRows, pickNumber, pickString, type Obj } from "../business-shared";

/** 候选自带的备注：来源、是否贴句边界、有没有被人工微调过。 */
export interface ClipNotes {
  origin: string;
  boundary: boolean;
  editedMs: number;
  rawStartMs: number | null;
  rawEndMs: number | null;
}

/** 候选自带的发布文案（封面信息藏在 copy.cover 里）。 */
export interface ClipCopy {
  title: string;
  description: string;
  tags: string[];
  coverPath: string;
  coverAtMs: number;
  coverSource: string;
}

export interface ClipCandidate {
  id: string;
  title: string;
  startMs: number;
  endMs: number;
  score: number | null;
  status: string;
  kind: string;
  reason: string;
  notes: ClipNotes;
  copy: ClipCopy;
}

/** reframe.safe_area() 的形状：1080x1920 画布上的像素。 */
export interface ClipSafeArea {
  top: number;
  bottom: number;
  width: number;
  height: number;
}

export interface ClipFocusPoint {
  tMs: number;
  x: number;
  manual: boolean;
}

export interface ClipPayload {
  durationMs: number;
  frameMs: number;
  fps: number;
  hasTranscript: boolean;
  sourcePath: string;
  /** 单位是秒：TimelinePanel 吃秒，后端给的是毫秒。 */
  boundaries: number[];
  safeArea: ClipSafeArea | null;
  focus: ClipFocusPoint[];
  candidates: ClipCandidate[];
}

export interface ClipExportRow {
  jobId: string;
  status: string;
  candidateId: string;
  path: string;
  name: string;
  bytes: number;
  durationMs: number;
  expectedMs: number;
  offsetMs: number;
  mode: string;
  subtitleMode: string;
  aspect: string;
  verticalMode: string;
  note: string;
  error: string;
  batchId: string;
  exists: boolean;
  createdAt: string;
}

export interface ClipExportBatch {
  batchId: string;
  rows: ClipExportRow[];
  ok: number;
  failed: number;
  running: number;
}

export interface ClipFocusState {
  focus: ClipFocusPoint[];
  detector: string;
  subject: string;
  subjects: Array<{ id: string; label: string }>;
  cuts: number;
  enhance: boolean;
  notes: string[];
}

const DEFAULT_FRAME_MS = 40;

function toNumberList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const out: number[] = [];
  for (const item of value) {
    if (typeof item === "number" && Number.isFinite(item)) out.push(item);
  }
  return out;
}

function toStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item) out.push(item);
  }
  return out;
}

function toBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

export function toClipCandidate(raw: Obj, index: number): ClipCandidate {
  const notes = asRecord(raw.notes);
  const copy = asRecord(raw.copy);
  const cover = asRecord(copy.cover);
  const ordinal = String(index + 1);
  return {
    id: pickString(raw, ["id"]) || "candidate-" + ordinal,
    title: pickString(raw, ["title", "name"]) || "clip " + ordinal,
    startMs: pickNumber(raw, ["start_ms", "startMs"]) ?? 0,
    endMs: pickNumber(raw, ["end_ms", "endMs"]) ?? 0,
    score: pickNumber(raw, ["score"]),
    status: pickString(raw, ["status"]) || "draft",
    kind: pickString(raw, ["kind"]) || "highlight",
    reason: pickString(raw, ["reason"]),
    notes: {
      origin: pickString(notes, ["origin"]),
      boundary: toBoolean(notes.boundary, false),
      editedMs: pickNumber(notes, ["edited_ms"]) ?? 0,
      rawStartMs: pickNumber(notes, ["raw_start_ms"]),
      rawEndMs: pickNumber(notes, ["raw_end_ms"]),
    },
    copy: {
      title: pickString(copy, ["title"]),
      description: pickString(copy, ["description"]),
      tags: toStringList(copy.tags),
      coverPath: pickString(cover, ["path"]),
      coverAtMs: pickNumber(cover, ["at_ms"]) ?? -1,
      coverSource: pickString(cover, ["source"]),
    },
  };
}

export function toClipFocusPoints(value: unknown): ClipFocusPoint[] {
  return asRows(value).map((row) => ({
    tMs: pickNumber(row, ["t_ms", "tMs"]) ?? 0,
    x: pickNumber(row, ["x"]) ?? 0.5,
    manual: toBoolean(row.manual, false),
  }));
}

export function toClipSafeArea(value: unknown): ClipSafeArea | null {
  const row = asRecord(value);
  const top = pickNumber(row, ["top"]);
  const bottom = pickNumber(row, ["bottom"]);
  if (top === null || bottom === null) return null;
  return {
    top,
    bottom,
    width: pickNumber(row, ["width"]) ?? 1080,
    height: pickNumber(row, ["height"]) ?? 1920,
  };
}

/**
 * 安全区换算成"占容器高度的比例"：VideoPlayer 的 safeArea prop 吃比例，
 * 而后端给的是 1080x1920 画布上的像素。
 */
export function safeAreaRatios(area: ClipSafeArea | null): { top: number; bottom: number } | null {
  if (!area || area.height <= 0) return null;
  return {
    top: Math.max(0, Math.min(0.5, area.top / area.height)),
    bottom: Math.max(0, Math.min(0.5, area.bottom / area.height)),
  };
}

export function toClipPayload(raw: Obj): ClipPayload {
  const frameMs = pickNumber(raw, ["frame_ms"]) ?? DEFAULT_FRAME_MS;
  const candidates = asRows(raw.candidates).map(toClipCandidate);
  const edges = toNumberList(raw.boundaries);
  return {
    durationMs: pickNumber(raw, ["duration_ms"]) ?? 0,
    frameMs: frameMs > 0 ? frameMs : DEFAULT_FRAME_MS,
    fps: pickNumber(raw, ["fps"]) ?? 0,
    hasTranscript: toBoolean(raw.has_transcript, false),
    sourcePath: pickString(raw, ["source_path"]),
    boundaries: (edges.length > 0 ? edges : candidates.map((item) => item.startMs)).map(
      (ms) => ms / 1000,
    ),
    safeArea: toClipSafeArea(raw.safe_area),
    focus: toClipFocusPoints(raw.focus),
    candidates,
  };
}

export function toClipFocusState(raw: Obj): ClipFocusState {
  return {
    focus: toClipFocusPoints(raw.focus),
    detector: pickString(raw, ["detector"]),
    subject: pickString(raw, ["subject"]),
    subjects: asRows(raw.subjects).map((row) => ({
      id: pickString(row, ["id"]),
      label: pickString(row, ["label", "id"]),
    })).filter((row) => Boolean(row.id)),
    cuts: toNumberList(raw.cuts).length,
    enhance: toBoolean(raw.enhance, true),
    notes: toStringList(raw.notes),
  };
}

export function toClipExportRows(value: unknown): ClipExportRow[] {
  return asRows(value).map((row) => ({
    jobId: pickString(row, ["job_id"]),
    status: pickString(row, ["status"]),
    candidateId: pickString(row, ["candidate_id"]),
    path: pickString(row, ["path"]),
    name: pickString(row, ["name"]),
    bytes: pickNumber(row, ["bytes"]) ?? 0,
    durationMs: pickNumber(row, ["duration_ms"]) ?? 0,
    expectedMs: pickNumber(row, ["expected_ms"]) ?? 0,
    offsetMs: pickNumber(row, ["offset_ms"]) ?? 0,
    mode: pickString(row, ["mode"]),
    subtitleMode: pickString(row, ["subtitle_mode"]),
    aspect: pickString(row, ["aspect"]),
    verticalMode: pickString(row, ["vertical_mode"]),
    note: pickString(row, ["note"]),
    error: pickString(row, ["error"]),
    batchId: pickString(row, ["batch_id"]),
    exists: toBoolean(row.exists, false),
    createdAt: pickString(row, ["created_at"]),
  })).filter((row) => Boolean(row.jobId));
}

export function isExportRunning(status: string): boolean {
  return status === "queued" || status === "running";
}

export function isExportFailed(status: string): boolean {
  return status === "failed" || status === "canceled";
}

/** 按 batch_id 分组；没有 batch_id 的单条导出各自成组。 */
export function groupExportRows(rows: ClipExportRow[]): ClipExportBatch[] {
  const buckets = new Map<string, ClipExportRow[]>();
  for (const row of rows) {
    const key = row.batchId || row.jobId;
    const list = buckets.get(key);
    if (list) list.push(row);
    else buckets.set(key, [row]);
  }
  const out: ClipExportBatch[] = [];
  for (const [batchId, list] of buckets) {
    out.push({
      batchId,
      rows: list,
      ok: list.filter((row) => row.status === "succeeded").length,
      failed: list.filter((row) => isExportFailed(row.status)).length,
      running: list.filter((row) => isExportRunning(row.status)).length,
    });
  }
  return out;
}

export function exportStatusKey(row: ClipExportRow): I18nKey {
  if (row.status === "succeeded") return row.exists ? "clip.exports.status.done" : "clip.exports.status.missing";
  if (row.status === "failed") return "clip.exports.status.failed";
  if (row.status === "canceled") return "clip.exports.status.canceled";
  if (row.status === "running") return "clip.exports.status.running";
  return "clip.exports.status.queued";
}

export function exportStatusTone(row: ClipExportRow): "ok" | "danger" | "warn" | "muted" {
  if (row.status === "succeeded") return row.exists ? "ok" : "warn";
  if (row.status === "failed" || row.status === "canceled") return "danger";
  return "muted";
}

export function candidateStatusKey(status: string): I18nKey {
  if (status === "locked") return "clip.status.locked";
  if (status === "rejected") return "clip.status.rejected";
  return "clip.status.draft";
}

export function candidateStatusTone(status: string): "accent" | "danger" | "muted" {
  if (status === "locked") return "accent";
  if (status === "rejected") return "danger";
  return "muted";
}

export function candidateKindKey(kind: string): I18nKey {
  if (kind === "segment") return "clip.kind.segment";
  if (kind === "highlight") return "clip.kind.highlight";
  return "clip.kind.unknown";
}

export function isCandidateLocked(candidate: ClipCandidate | null): boolean {
  return Boolean(candidate) && candidate?.status === "locked";
}

/** 秒，保留一位小数；列表里要能一眼看出"这条多长"。 */
export function formatDurationSeconds(ms: number): string {
  const seconds = Math.max(0, ms) / 1000;
  return seconds.toFixed(1);
}

const TAG_SEPARATORS = " ,;，；、\t\n\r";

/**
 * 标签输入框 -> string[]。故意不用正则：全局扫描禁 [A-Za-z] 字符类，
 * 逐字符切分既能吃空格也能吃全角逗号，还不会踩那条禁令。
 */
export function parseTagList(text: string): string[] {
  const out: string[] = [];
  let buffer = "";
  for (const ch of String(text ?? "")) {
    if (TAG_SEPARATORS.indexOf(ch) >= 0) {
      if (buffer) out.push(buffer);
      buffer = "";
      continue;
    }
    buffer += ch;
  }
  if (buffer) out.push(buffer);
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of out) {
    let tag = raw;
    while (tag.length > 0 && tag.charAt(0) === "#") tag = tag.slice(1);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    unique.push(tag);
  }
  return unique;
}

export function joinTagList(tags: string[]): string {
  return tags.join(" ");
}

/** 发布文案：标题 / 简介 / #标签，中间空行分隔，直接贴进平台。 */
export function buildPublishCopy(title: string, description: string, tags: string[]): string {
  const parts: string[] = [];
  if (title.trim()) parts.push(title.trim());
  if (description.trim()) parts.push(description.trim());
  if (tags.length > 0) parts.push(tags.map((tag) => "#" + tag).join(" "));
  return parts.join("\n\n");
}
