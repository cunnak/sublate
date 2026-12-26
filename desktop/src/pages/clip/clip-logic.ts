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
import {
  effectiveDurationMs,
  fromRpcDroppedRanges,
  fromRpcRanges,
  originalDurationMs,
  reconcileDropped,
  savedRatio,
  type ClipRange,
  type DroppedRange,
} from "../../timeline/multi-range";

/** 候选自带的备注：来源、是否贴句边界、有没有被人工微调过、去水档位与被剔除的段。 */
export interface ClipNotes {
  origin: string;
  boundary: boolean;
  editedMs: number;
  rawStartMs: number | null;
  rawEndMs: number | null;
  /** 三级树层级："chapter"（大章）| "section"（小节）| ""（旧数据 / 短片扁平 segment）。 */
  tier: "chapter" | "section" | "";
  /** 章节论点摘要；可能为空，界面回退 reason。 */
  thesis: string;
  /** 去水档位（"" | "light" | "standard" | "aggressive"）；没去水过就是空串。 */
  compactLevel: string;
  /** 去水前的原始区间（后端 clip.compact.restore 就按它回写）。 */
  originalRanges: ClipRange[];
  /** 被剔除的水段；已按当前 ranges 对过账，落在保留段里的不再出现。 */
  droppedRanges: DroppedRange[];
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
  /**
   * 画面副标题（Q8）：章节标题卡上标题下面那一行，也是 B 站空降简介里 `｜` 后面那半句。
   * 后端 `_candidate_row` 三级回退 notes.subtitle → summary → description；空串 = 没有。
   */
  subtitle: string;
  startMs: number;
  endMs: number;
  score: number | null;
  status: string;
  kind: string;
  reason: string;
  /** 视觉精析状态（notes.refine_status：vision / skipped_static，未精析为空串）。 */
  refined: boolean;
  refineStatus: string;
  bestCoverMs: number | null;
  visualTerms: string[];
  visualSummary: string;
  notes: ClipNotes;
  copy: ClipCopy;
  /** highlight 挂靠的章节 id；顶层候选为 null。 */
  parentId: string | null;
  /** 多段有效区间（v9）。单段候选也一定有一行。 */
  ranges: ClipRange[];
  /** 有效时长 = 各子段之和；去水之后比 endMs - startMs 短。 */
  effectiveMs: number;
  /** 子段数 > 1。导出必须走 precise，后端 VALIDATION 门禁会拦 fast。 */
  isMultiRange: boolean;
  /** 后端按 notes.original_ranges 与当前 ranges 的坐标差算出来的「已去水」。 */
  compacted: boolean;
  /** 原始（未去水）时长；没去水过时等于 effectiveMs。 */
  originalMs: number;
  /** 已省比例（0–1）。 */
  savedRatio: number;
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

export interface ClipSubtitleHealth {
  count: number;
  longCount: number;
  maxChars: number;
  maxDurMs: number;
}

export interface ClipVisualLayout {
  recommendedHudPosition: string;
  occupiedCorners: string[];
  hasBottomHardsub: boolean;
  safeSubtitleMarginV: number | null;
  summary: string;
}

export function toClipVisualLayout(raw: unknown): ClipVisualLayout | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = asRecord(raw);
  const pos = pickString(obj, ["recommended_hud_position"]);
  if (!pos) return null;
  const margin = pickNumber(obj, ["safe_subtitle_margin_v"]);
  return {
    recommendedHudPosition: pos,
    occupiedCorners: toStringList(obj.occupied_corners),
    hasBottomHardsub: toBoolean(obj.has_bottom_hardsub, false),
    safeSubtitleMarginV: margin,
    summary: pickString(obj, ["summary"]),
  };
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
  subtitleHealth: ClipSubtitleHealth;
  visualLayout: ClipVisualLayout | null;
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
  const startMs = pickNumber(raw, ["start_ms", "startMs"]) ?? 0;
  const endMs = pickNumber(raw, ["end_ms", "endMs"]) ?? 0;
  // ranges 缺字段时回退成单段 [start, end]；后端 _candidate_row 本来就这么兜底，
  // 这里再兜一次是为了兼容「老后端 / 坏行」不抛。
  const parsed = fromRpcRanges(raw.ranges);
  const ranges = parsed.length > 0 ? parsed : [{ startMs, endMs }];
  const droppedRanges = reconcileDropped(ranges, fromRpcDroppedRanges(notes.dropped_ranges));
  const originalRanges = fromRpcRanges(notes.original_ranges);
  const effectiveMs = effectiveDurationMs(ranges);
  const originalMs =
    originalRanges.length > 0
      ? effectiveDurationMs(originalRanges)
      : originalDurationMs(ranges, droppedRanges);
  const parentId = pickString(raw, ["parent_id"]);
  const rawTier = pickString(notes, ["tier"]);
  const tier: "chapter" | "section" | "" =
    rawTier === "chapter" || rawTier === "section" ? rawTier : "";
  return {
    id: pickString(raw, ["id"]) || "candidate-" + ordinal,
    title: pickString(raw, ["title", "name"]) || "clip " + ordinal,
    subtitle: pickString(raw, ["subtitle"]),
    startMs,
    endMs,
    score: pickNumber(raw, ["score"]),
    status: pickString(raw, ["status"]) || "draft",
    kind: pickString(raw, ["kind"]) || "highlight",
    reason: pickString(raw, ["reason"]),
    refined: toBoolean(notes.refined, false) || Boolean(pickString(notes, ["refine_status"])),
    refineStatus: pickString(notes, ["refine_status"]),
    bestCoverMs: pickNumber(notes, ["best_cover_ms"]),
    visualTerms: toStringList(notes.visual_terms),
    visualSummary: pickString(notes, ["visual_summary"]),
    notes: {
      origin: pickString(notes, ["origin"]),
      boundary: toBoolean(notes.boundary, false),
      editedMs: pickNumber(notes, ["edited_ms"]) ?? 0,
      rawStartMs: pickNumber(notes, ["raw_start_ms"]),
      rawEndMs: pickNumber(notes, ["raw_end_ms"]),
      tier,
      thesis: pickString(notes, ["thesis"]),
      compactLevel: pickString(notes, ["compact_level"]),
      originalRanges,
      droppedRanges,
    },
    copy: {
      title: pickString(copy, ["title"]),
      description: pickString(copy, ["description"]),
      tags: toStringList(copy.tags),
      coverPath: pickString(cover, ["path"]),
      coverAtMs: pickNumber(cover, ["at_ms"]) ?? -1,
      coverSource: pickString(cover, ["source"]),
    },
    parentId: parentId || null,
    ranges,
    effectiveMs,
    isMultiRange: ranges.length > 1,
    compacted: toBoolean(raw.compacted, droppedRanges.length > 0),
    originalMs,
    savedRatio: savedRatio(effectiveMs, originalMs),
  };
}

/** 三级树的节点角色：大章 / 小节 / 高光。 */
export type ClipChapterTier = "chapter" | "section" | "highlight";

/** notes.tier 的安全解析：只认 "chapter" / "section"，其它（含旧数据空串）回空串。 */
export function candidateTier(candidate: ClipCandidate): "chapter" | "section" | "" {
  const tier = candidate.notes.tier;
  return tier === "chapter" || tier === "section" ? tier : "";
}

/**
 * 节点在树里的角色：highlight 永远是高光；segment 按 notes.tier 分大章 / 小节。
 * 旧数据与短片扁平 segment（notes.tier 为空）一律算小节——不伪造大章层。
 */
export function chapterNodeTier(candidate: ClipCandidate): ClipChapterTier {
  if (candidate.kind !== "segment") return "highlight";
  return candidateTier(candidate) === "chapter" ? "chapter" : "section";
}

/**
 * 章节树的一个节点（大章 → 小节 → 高光 递归）。
 *
 * `candidate` 是节点自己；`chapter` 是与它同值的兼容别名，老调用方读
 * `node.chapter.id` 不会红。`children` 现在是递归节点数组（旧形状是候选数组）。
 */
export function sortChapterChildrenByStart(nodes: readonly ClipChapterNode[]): ClipChapterNode[] {
  const byStart = (a: ClipChapterNode, b: ClipChapterNode): number =>
    (a.candidate.startMs ?? 0) - (b.candidate.startMs ?? 0);
  return nodes.map((node) => ({
    ...node,
    children: sortChapterChildrenByStart([...node.children].sort(byStart)),
  }));
}

export interface ClipChapterNode {
  candidate: ClipCandidate;
  /** 与 candidate 同值，只为兼容旧调用方；新代码请读 candidate。 */
  chapter: ClipCandidate;
  tier: ClipChapterTier;
  children: ClipChapterNode[];
}

/**
 * 分组成三级章节树（大章 segment → 小节 segment → 高光 highlight）。
 *
 * 规则：
 *   - 父节点必须存在且 kind === "segment"；父不存在、父是 highlight、自环一律上浮到顶层；
 *   - 父链撞回自己（环）时整条边作废、本节点上浮——绝不死循环，也绝不丢节点；
 *   - 短片扁平数据（没有 segment → segment 嵌套）自然呈现两层，不造空套娃层。
 * 每个候选恰好出现在一处（顶层或某个父节点的 children），不会重复也不会消失。
 */
export function buildChapterTree(candidates: readonly ClipCandidate[]): ClipChapterNode[] {
  const byId = new Map<string, ClipCandidate>();
  for (const item of candidates) {
    if (!byId.has(item.id)) byId.set(item.id, item);
  }

  /** 解析「有效父节点 id」；环 / 父不存在 / 父不是 segment 一律回 null（上浮到顶层）。 */
  const resolveParent = (item: ClipCandidate): string | null => {
    const parentId = item.parentId;
    if (!parentId) return null;
    const parent = byId.get(parentId);
    if (!parent || parent.kind !== "segment") return null;
    const seen = new Set<string>([item.id]);
    let cursor: ClipCandidate = parent;
    // 沿父链上溯：撞回自己 = 自己就在环上，上浮；撞到别的重复节点 = 环不在自己身上，保留挂靠。
    for (;;) {
      if (seen.has(cursor.id)) return cursor.id === item.id ? null : parent.id;
      seen.add(cursor.id);
      const nextId = cursor.parentId;
      if (!nextId) return parent.id;
      const next = byId.get(nextId);
      if (!next || next.kind !== "segment") return parent.id;
      cursor = next;
    }
  };

  const childrenByParent = new Map<string, ClipCandidate[]>();
  const tops: ClipCandidate[] = [];
  for (const item of candidates) {
    const parentId = resolveParent(item);
    if (parentId === null) {
      tops.push(item);
      continue;
    }
    const list = childrenByParent.get(parentId);
    if (list) list.push(item);
    else childrenByParent.set(parentId, [item]);
  }

  const toNode = (candidate: ClipCandidate): ClipChapterNode => ({
    candidate,
    chapter: candidate,
    tier: chapterNodeTier(candidate),
    children: (childrenByParent.get(candidate.id) ?? []).map(toNode),
  });
  return tops.map(toNode);
}

/** nodeId 的父链上是否出现 ancestorId（带环保护，绝不死循环）。 */
function isAncestorOf(
  ancestorId: string,
  nodeId: string,
  byId: Map<string, ClipCandidate>,
  limit: number,
): boolean {
  const seen = new Set<string>();
  let cursor = byId.get(nodeId);
  let guard = 0;
  while (cursor && cursor.parentId && guard <= limit) {
    guard += 1;
    const nextId = cursor.parentId;
    if (nextId === ancestorId) return true;
    if (seen.has(nextId)) return false;
    seen.add(nextId);
    cursor = byId.get(nextId);
  }
  return false;
}

/**
 * 勾选清单里「可以合并为大章」的小节 id：去重、只留存在的 segment、且两两无祖先包含关系。
 * 合并参数（section_ids）就用这份清单，不夹带高光与大章。
 */
export function mergeableSectionIds(
  selectedIds: readonly string[],
  candidates: readonly ClipCandidate[],
): string[] {
  const byId = new Map<string, ClipCandidate>();
  for (const item of candidates) byId.set(item.id, item);
  const picked: ClipCandidate[] = [];
  const seen = new Set<string>();
  for (const id of selectedIds) {
    if (seen.has(id)) continue;
    const found = byId.get(id);
    if (!found || found.kind !== "segment") continue;
    seen.add(id);
    picked.push(found);
  }
  const kept: ClipCandidate[] = [];
  for (const item of picked) {
    const nested = picked.some(
      (other) => other.id !== item.id && isAncestorOf(item.id, other.id, byId, candidates.length),
    );
    if (!nested) kept.push(item);
  }
  return kept.map((item) => item.id);
}

/**
 * 「合并为大章」是否可点：≥ 2 条、全部是 segment、且互相没有祖先包含关系。
 * 供按钮启停与禁用态提示共用（禁用原因见 mergeBlockKey）。
 */
export function canMergeSections(
  selectedIds: readonly string[],
  candidates: readonly ClipCandidate[],
): boolean {
  return mergeBlockKey(selectedIds, candidates) === null;
}

/** 合并被拦的原因（null = 可合并）；文案键由渲染层 t() 出来。 */
export function mergeBlockKey(
  selectedIds: readonly string[],
  candidates: readonly ClipCandidate[],
): I18nKey | null {
  if (selectedIds.length < 2) return "clip.chapter.merge.block.tooFew";
  const byId = new Map<string, ClipCandidate>();
  for (const item of candidates) byId.set(item.id, item);
  const picked: ClipCandidate[] = [];
  const seen = new Set<string>();
  for (const id of selectedIds) {
    if (seen.has(id)) continue;
    const found = byId.get(id);
    if (!found) continue;
    seen.add(id);
    picked.push(found);
  }
  if (picked.some((item) => item.kind !== "segment")) return "clip.chapter.merge.block.notSegment";
  if (picked.length < 2) return "clip.chapter.merge.block.tooFew";
  for (const item of picked) {
    for (const other of picked) {
      if (other.id === item.id) continue;
      if (isAncestorOf(item.id, other.id, byId, candidates.length)) {
        return "clip.chapter.merge.block.nested";
      }
    }
  }
  return null;
}

/** 某节点下是否挂着子节点（删除时用来决定要不要弹「仅删当前 / 连同子节点」二选一）。 */
export function hasChildCandidates(
  candidateId: string,
  candidates: readonly ClipCandidate[],
): boolean {
  if (!candidateId) return false;
  return candidates.some((item) => item.id !== candidateId && item.parentId === candidateId);
}

/** 来源徽章：AI / 主题聚合 / 规则兜底。 */
export function candidateOriginKey(candidate: ClipCandidate): "ai" | "topic" | "rule" {
  const origin = candidate.notes.origin;
  if (origin === "topic_compile") return "topic";
  if (origin === "rule") return "rule";
  return "ai";
}

/** 多段（或已去水）候选导出必须走精确重编码：fast 会因关键帧偏移漏出已删内容。 */
export function requiresPreciseExport(candidate: ClipCandidate | null): boolean {
  if (!candidate) return false;
  return candidate.isMultiRange || candidate.ranges.length !== 1;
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

export function toClipSubtitleHealth(value: unknown): ClipSubtitleHealth {
  const row = asRecord(value);
  const nonNeg = (n: number | null): number => (n !== null && n > 0 ? Math.floor(n) : 0);
  return {
    count: nonNeg(pickNumber(row, ["count"])),
    longCount: nonNeg(pickNumber(row, ["long_count", "longCount"])),
    maxChars: nonNeg(pickNumber(row, ["max_chars", "maxChars"])),
    maxDurMs: nonNeg(pickNumber(row, ["max_dur_ms", "maxDurMs"])),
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
    subtitleHealth: toClipSubtitleHealth(raw.subtitle_health),
    visualLayout: toClipVisualLayout(raw.visual_layout),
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

const TAG_SEPARATORS = " ,;\uFF0C\uFF1B\u3001\t\n\r";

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

/* ---------------------------------------------------------- 顶栏规格摘要 */

/**
 * 顶栏「导出当前」旁边那句只读规格摘要（例：`16:9 · 精确 · 无字幕`）由哪三段组成。
 *
 * 只吐词条 key，渲染层自己 t() —— 摘要必须跟着当前画幅 / 模式 / 字幕模式实时联动，
 * 所以不能缓存成字符串。未知取值回落到默认值，不把后端枚举裸显给用户。
 */
const SPEC_ASPECT_KEYS: Record<string, I18nKey> = {
  "16x9": "clip.specSummary.aspect.16x9",
  "9x16": "clip.specSummary.aspect.9x16",
};

/** 已下线的旧值 1x1 归一化回后端真实支持的 16x9；其他值原样当作 16x9。 */
export function normalizeClipAspect(aspect: string): "16x9" | "9x16" {
  return String(aspect ?? "") === "9x16" ? "9x16" : "16x9";
}
const SPEC_MODE_KEYS: Record<string, I18nKey> = {
  precise: "clip.spec.precise",
  fast: "clip.spec.fast",
};
const SPEC_SUBTITLE_KEYS: Record<string, I18nKey> = {
  none: "clip.specSummary.subtitle.none",
  soft: "clip.specSummary.subtitle.soft",
  hard: "clip.specSummary.subtitle.hard",
};

export function clipSpecSummaryKeys(aspect: string, mode: string, subtitleMode: string): I18nKey[] {
  return [
    SPEC_ASPECT_KEYS[normalizeClipAspect(aspect)] ?? "clip.specSummary.aspect.16x9",
    SPEC_MODE_KEYS[mode] ?? "clip.spec.precise",
    SPEC_SUBTITLE_KEYS[subtitleMode] ?? "clip.specSummary.subtitle.none",
  ];
}

/** 发布文案：标题 / 简介 / #标签，中间空行分隔，直接贴进平台。 */
export function buildPublishCopy(title: string, description: string, tags: string[]): string {
  const parts: string[] = [];
  if (title.trim()) parts.push(title.trim());
  if (description.trim()) parts.push(description.trim());
  if (tags.length > 0) parts.push(tags.map((tag) => "#" + tag).join(" "));
  return parts.join("\n\n");
}

/* ============================================================ Phase 2 Q5–Q8 */
/* 章节 HUD / 响度均衡 / MP4 章节 / B 站空降简介的纯函数层：
   只做枚举收敛、夹紧与投影，不发 RPC、不碰 React、不写文案。 */

/** 与 shared/ipc-contract.ts 的 ClipHud* 逐字同形。 */
export type ClipHudMode = "chapter_card" | "card_and_badge";
export type ClipHudStyle = "dark" | "light" | "minimal";
export type ClipHudPosition = "top_left" | "top_right";

/** 「导出与交付」Tab 里那一组 Phase 2 开关的界面状态。 */
export interface ClipHudSettings {
  enabled: boolean;
  mode: ClipHudMode;
  style: ClipHudStyle;
  position: ClipHudPosition;
  /** 章节卡停留秒数；提交前一定过 `clampHudDurationSec`。 */
  durationSec: number;
  loudnorm: boolean;
  writeChapters: boolean;
}

export const HUD_DURATION_MIN_SEC = 3;
export const HUD_DURATION_MAX_SEC = 10;
export const HUD_DURATION_DEFAULT_SEC = 5;

export const DEFAULT_CLIP_HUD_SETTINGS: ClipHudSettings = {
  enabled: false,
  mode: "chapter_card",
  style: "dark",
  position: "top_left",
  durationSec: HUD_DURATION_DEFAULT_SEC,
  loudnorm: false,
  writeChapters: false,
};

/** 停留时长夹到后端接受区间；非有限值回落默认（用户清空输入框不该把 0 提交上去）。 */
export function clampHudDurationSec(value: number): number {
  if (!Number.isFinite(value)) return HUD_DURATION_DEFAULT_SEC;
  return Math.min(HUD_DURATION_MAX_SEC, Math.max(HUD_DURATION_MIN_SEC, value));
}

/**
 * 三项任一为真，后端就会把导出模式**静默升级**到 precise。
 * 前端必须同步锁 `precise` 并给出原因，否则用户以为 fast 生效了。
 */
export function hudLocksPrecise(settings: ClipHudSettings): boolean {
  return settings.enabled || settings.loudnorm || settings.writeChapters;
}

/**
 * `clip.hud.preview` 的画幅：后端 `normalize_aspect` 只认 16x9 / 9x16，
 * 导出画幅里的 `1x1` 原样透传会被判 VALIDATION。
 */
export function hudPreviewAspect(aspect: string): "16x9" | "9x16" {
  return normalizeClipAspect(aspect);
}

/** 章节卡只能挂在章节（segment）上：高光 / 自定义主题没有章节结构，后端会判 VALIDATION。 */
export function isHudCapableKind(kind: string): boolean {
  return kind === "segment";
}

/**
 * HUD 开关该不该被禁用：勾选清单优先（批量 / 合并都按它提交），没勾选才看当前单选。
 * 两种情况都要求目标是章节——否则点了「导出」才吃后端报错。
 */
export function hudBlockedBySelection(
  selectedKind: string | null,
  checkedKinds: readonly string[],
): boolean {
  if (checkedKinds.length > 0) return checkedKinds.some((kind) => !isHudCapableKind(kind));
  return selectedKind !== null && !isHudCapableKind(selectedKind);
}

/** `clip.chapters.text` 的一行：时间码后端已经格式化好，前端不再自己算。 */
export interface ClipChapterRow {
  index: number;
  startMs: number;
  endMs: number;
  timecode: string;
  title: string;
  subtitle: string;
}

/** B 站「章节文本编辑器」单条章节名硬上限（字符数）。 */
export const BILIBILI_CHAPTER_TITLE_MAX = 16;

/** B 站 16 字章节上限只约束正片章节（segment），高光（highlight）不受此限。 */
export function shouldEnforceBiliChapterTitleLimit(candidate: { kind?: string | null } | null | undefined): boolean {
  return candidate?.kind === "segment";
}

export const BILIBILI_CHAPTER_MAX_COUNT = 10;

export interface ClipChaptersText {
  /** 后端回显这次算的是哪一种范围；认不出来就留空串。 */
  scope: "merged" | "candidate" | "project" | "";
  totalMs: number;
  rows: ClipChapterRow[];
  /** B 站章节文本编辑器可直接粘贴的纯文本（标题 ≤ 16 字）；没有章节时是空串。 */
  text: string;
  /** 导出时因超过 16 字被自动裁剪的章数。 */
  truncatedCount: number;
  /** 相邻章节起点间隔小于 5 秒的处数。 */
  shortGapCount: number;
  /** 超出 B 站章节上限（默认 10 章）的章数。 */
  overLimitCount: number;
  /** B 站章节数量上限（默认 10）。 */
  maxCount: number;
}

/** 投影 `clip.chapters.text` 的返回；字段缺失一律给安全默认值，绝不抛。 */
export function toClipChaptersText(raw: Obj): ClipChaptersText {
  const rawScope = pickString(raw, ["scope"]);
  const scope = rawScope === "merged" || rawScope === "candidate" || rawScope === "project" ? rawScope : "";
  return {
    scope,
    totalMs: pickNumber(raw, ["total_ms"]) ?? 0,
    rows: asRows(raw.rows).map((row, order) => ({
      index: pickNumber(row, ["index"]) ?? order + 1,
      startMs: pickNumber(row, ["start_ms"]) ?? 0,
      endMs: pickNumber(row, ["end_ms"]) ?? 0,
      timecode: pickString(row, ["timecode"]),
      title: pickString(row, ["title"]),
      subtitle: pickString(row, ["subtitle"]),
    })),
    text: pickString(raw, ["text"]),
    truncatedCount: pickNumber(raw, ["truncated_count"]) ?? 0,
    shortGapCount: pickNumber(raw, ["short_gap_count"]) ?? 0,
    overLimitCount: pickNumber(raw, ["over_limit_count"]) ?? 0,
    maxCount: pickNumber(raw, ["max_count"]) ?? BILIBILI_CHAPTER_MAX_COUNT,
  };
}

/** 统计 `clip.export.merged` 返回的 `merged_from`（字符串 ID 数组）中有效章数。 */
export function countMergedChapters(raw: unknown): number {
  if (!Array.isArray(raw)) return 0;
  return raw.filter((item) => typeof item === "string" && item.trim().length > 0).length;
}


/** 源片总长读数：四舍五入到整秒，mm:ss（≥1h 用 hh:mm:ss），与精确毫秒区间 / 帧时间码分层。 */
export function formatSourceDurationLabel(ms: number): string {
  const total = Math.max(0, Math.round(Number.isFinite(ms) ? ms / 1000 : 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (value: number): string => String(value).padStart(2, "0");
  return hours > 0 ? pad(hours) + ":" + pad(minutes) + ":" + pad(secs) : pad(minutes) + ":" + pad(secs);
}
