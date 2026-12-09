/**
 * library-logic.ts —— 素材库页的纯逻辑层（Sublate Parity 批次 3 / #4 #18）。
 * ---------------------------------------------------------------------------
 * 三条约定：
 *  1. 不 import react、不碰 window/document、不发 RPC。只吃后端原始载荷，
 *     吐渲染层要的形状；T3 用 vite 把它打成 ESM 做单测。
 *  2. 面向用户的文案一律返回 **i18n key**，调用方 `t(key, params)` 解析。
 *     代码行零裸中文，兜底文案住在 zh-CN.ts。
 *  3. 常量对齐后端真源：阶段 = `video_workbench/core/stages.py` 的 STAGE_ORDER，
 *     排序 = `video_workbench/infra/repo.py` 的 SORTS（只有四个），
 *     来源分组 = `video_workbench/app/service.py` 的 SOURCE_GROUPS。
 */

/* ------------------------------------------------------------------ 内部取值 */

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function num(value: unknown): number {
  const raw = typeof value === "number" ? value : Number(value);
  return Number.isFinite(raw) ? raw : 0;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/* ---------------------------------------------------------------------- 阶段 */

/** 与 stages.py 的 STAGE_ORDER 同序：new → downloaded → subtitle → … → published。 */
export const STAGE_KEYS = [
  "new",
  "downloaded",
  "subtitle",
  "transcribed",
  "summarized",
  "clipped",
  "merged",
  "published",
] as const;

export type StageKey = (typeof STAGE_KEYS)[number];

/** 阶段 → i18n key。渲染层只认这张表，不许自己拼字符串。 */
export const STAGE_LABELS: Record<StageKey, string> = {
  new: "library.stage.new",
  downloaded: "library.stage.downloaded",
  subtitle: "library.stage.subtitle",
  transcribed: "library.stage.transcribed",
  summarized: "library.stage.summarized",
  clipped: "library.stage.clipped",
  merged: "library.stage.merged",
  published: "library.stage.published",
};

/** 后端 `_MISSING_LABEL` 的对应物：未知/空阶段一律落到这一条，绝不回显裸英文键。 */
export const STAGE_UNKNOWN_LABEL = "library.stage.unknown";
export const STAGE_ALL_LABEL = "library.stage.all";

function isStageKey(value: string): value is StageKey {
  return (STAGE_KEYS as readonly string[]).indexOf(value) >= 0;
}

/** 阶段键 → i18n key。空串、未知键、非字符串全部回落 `library.stage.unknown`。 */
export function stageLabel(key: unknown): string {
  const raw = text(key);
  if (!raw) return STAGE_UNKNOWN_LABEL;
  if (raw === "all") return STAGE_ALL_LABEL;
  return isStageKey(raw) ? STAGE_LABELS[raw] : STAGE_UNKNOWN_LABEL;
}

/** 阶段下拉的选项表（含 new 与 subtitle 这两个老页面漏掉的）。 */
export function stageOptions(): Array<{ value: StageKey; label: string }> {
  return STAGE_KEYS.map((value) => ({ value, label: STAGE_LABELS[value] }));
}

/* ---------------------------------------------------------------------- 排序 */

/** 只准这四个，与 repo.py 的 SORTS 逐字一致；title_asc / duration_desc 在后端不存在。 */
export const SORT_VALUES = ["created_desc", "created_asc", "collection_index", "title"] as const;

export type SortValue = (typeof SORT_VALUES)[number];

export interface SortOption {
  value: SortValue;
  label: string;
}

export const SORT_OPTIONS: readonly SortOption[] = [
  { value: "created_desc", label: "library.sort.createdDesc" },
  { value: "created_asc", label: "library.sort.createdAsc" },
  { value: "collection_index", label: "library.sort.collectionIndex" },
  { value: "title", label: "library.sort.title" },
];

export const DEFAULT_SORT: SortValue = "created_desc";

/** 把任意输入折成一个合法排序值；非法一律回落最新创建。 */
export function normalizeSort(value: unknown): SortValue {
  const raw = text(value);
  return (SORT_VALUES as readonly string[]).indexOf(raw) >= 0 ? (raw as SortValue) : DEFAULT_SORT;
}

/* ------------------------------------------------------------------ 来源分组 */

/** 与 service.py 的 SOURCE_GROUPS 逐字一致。 */
export const SOURCE_GROUP_VALUES = ["local", "unassigned", "other"] as const;

export type SourceGroup = (typeof SOURCE_GROUP_VALUES)[number];

export interface SourceGroupOption {
  value: SourceGroup;
  label: string;
}

export const SOURCE_GROUPS: readonly SourceGroupOption[] = [
  { value: "local", label: "library.source.local" },
  { value: "unassigned", label: "library.source.unassigned" },
  { value: "other", label: "library.source.other" },
];

export interface SourceFilterInput {
  collection?: unknown;
  group?: unknown;
}

export interface SourceFilter {
  collection: string;
  group: "" | SourceGroup;
}

/**
 * 合集与来源分组**互斥**：后端 `_library_source_keys` 两个都给会直接报错。
 * 规则：合集优先（用户点合集就是明确意图），此时把 group 清空。
 */
export function normalizeSourceFilter(input?: SourceFilterInput | null): SourceFilter {
  const src = record(input);
  const collection = text(src.collection);
  const rawGroup = text(src.group);
  const group =
    (SOURCE_GROUP_VALUES as readonly string[]).indexOf(rawGroup) >= 0 ? (rawGroup as SourceGroup) : "";
  if (collection) return { collection, group: "" };
  return { collection: "", group };
}

/* ------------------------------------------------------------------ 导入结果 */

export interface ImportSummary {
  imported: number;
  skipped: number;
  failed: number;
  /** i18n key：调用方 `t(text, params)` 取整句。 */
  text: string;
  params: { imported: number; skipped: number; failed: number };
}

/** importer.py 的三类计数：imported / skipped（已导入）/ failed。 */
export function summarizeImportResult(raw: unknown): ImportSummary {
  const src = record(raw);
  const imported = list(src.imported).length || num(src.imported);
  const skipped = list(src.skipped).length || num(src.skipped);
  const failed = list(src.failed).length || num(src.failed);
  const total = imported + skipped + failed;
  let key = "library.import.summary.imported";
  if (total === 0) key = "library.import.summary.none";
  else if (skipped > 0) key = "library.import.summary.all";
  else if (failed > 0) key = "library.import.summary.failedOnly";
  return { imported, skipped, failed, text: key, params: { imported, skipped, failed } };
}

/* ---------------------------------------------------------------------- 分页 */

/** 每页只准这三档，与 LibraryPage 的下拉一致；默认 50。 */
export const PAGE_LIMITS = [20, 50, 100] as const;
export const DEFAULT_PAGE_LIMIT = 50;

export interface PageInput {
  total?: unknown;
  limit?: unknown;
  offset?: unknown;
}

export interface PageInfo {
  total: number;
  limit: number;
  offset: number;
  page: number;
  pages: number;
  hasPrev: boolean;
  hasNext: boolean;
  params: { page: number; pages: number; total: number };
}

export function pageInfo(input?: PageInput | null): PageInfo {
  const src = record(input);
  const total = Math.max(0, Math.trunc(num(src.total)));
  const rawLimit = Math.trunc(num(src.limit));
  const limit = (PAGE_LIMITS as readonly number[]).indexOf(rawLimit) >= 0 ? rawLimit : DEFAULT_PAGE_LIMIT;
  const offset = Math.max(0, Math.trunc(num(src.offset)));
  const pages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(pages, Math.floor(offset / limit) + 1);
  return {
    total,
    limit,
    offset,
    page,
    pages,
    hasPrev: page > 1,
    hasNext: page < pages,
    params: { page, pages, total },
  };
}

/* ---------------------------------------------------------------- 预览代理文案 */

export const PROXY_CREATE_LABEL = "library.proxy.create";
export const PROXY_CLEAR_LABEL = "library.proxy.clear";

/**
 * 代理按钮的 tooltip。三个语义点必须同时在：720p、不影响导出画质、不是网络代理。
 * 后半句是老版本最容易误解的地方 —— 用户以为「代理」是要连服务器。
 */
export const PROXY_TOOLTIP = "library.proxy.tooltip";

/** 有代理 → 按钮变成「清理预览代理」；没有 → 「生成预览代理」。 */
export function proxyLabel(hasProxy: unknown): string {
  const on = hasProxy === true || hasProxy === 1 || text(hasProxy) === "true";
  return on ? PROXY_CLEAR_LABEL : PROXY_CREATE_LABEL;
}

/* -------------------------------------------------------------------- 行标记 */

export interface RowFlags {
  /** 只认 archived_at：老代码读的是不存在的 archived 键，永远 false。 */
  archived: boolean;
  /** 磁盘上已不在的素材文件数。 */
  missing: number;
  missingPaths: string[];
  hasProxy: boolean;
}

export function rowFlags(row: unknown): RowFlags {
  const src = record(row);
  const missingPaths = list(src.missing)
    .map((item) => text(item))
    .filter((item) => item.length > 0);
  const proxyPath = text(src.proxy_path) || text(src.proxy);
  return {
    archived: text(src.archived_at).length > 0,
    missing: missingPaths.length,
    missingPaths,
    hasProxy: src.has_proxy === true || proxyPath.length > 0,
  };
}

/* ---------------------------------------------------------------- 来源树分组 */

export interface GroupedRows<T> {
  local: T[];
  unassigned: T[];
  other: T[];
  counts: Record<SourceGroup, number>;
}

/**
 * 未归集区的分组：本地文件 / 未归集的收藏 / 其它来源。
 * 已经有合集的行走 `other` —— 它属于合集树，不在这棵树里重复出现。
 */
export function groupTree<T>(rows: readonly T[]): GroupedRows<T> {
  const out: GroupedRows<T> = {
    local: [],
    unassigned: [],
    other: [],
    counts: { local: 0, unassigned: 0, other: 0 },
  };
  for (const row of rows || []) {
    const src = record(row);
    // 两种形状都要认：后端 RPC 行是 snake_case（collection_title / source_kind），
    // 前端 LibraryRow 是 camelCase（collection / sourceKind）。只认一种会让界面
    // 上每一行都落进 other，本地计数恒 0。
    const collection = text(src.collection_title) || text(src.collection);
    const kind = text(src.source_kind) || text(src.sourceKind);
    const bvid = text(src.bvid);
    let bucket: SourceGroup = "other";
    if (!collection && kind === "local") bucket = "local";
    else if (!collection && kind !== "local" && bvid) bucket = "unassigned";
    out[bucket].push(row);
    out.counts[bucket] += 1;
  }
  return out;
}

export interface CollectionNode {
  /** 合集名（后端原样，不翻译、不改写）。 */
  name: string;
  count: number;
}

/**
 * 合集树节点：按行上的合集名聚合，计数降序、同数按名称升序，保证渲染稳定。
 * 合集与来源分组互斥（见 normalizeSourceFilter），所以这里只出合集，不出分组。
 * 无合集的行不出节点 —— 空树高度为 0，页面不留空白带。
 */
export function collectionNodes<T>(rows: readonly T[]): CollectionNode[] {
  const counts = new Map<string, number>();
  for (const row of rows || []) {
    const src = record(row);
    const name = text(src.collection_title) || text(src.collection);
    if (!name) continue;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}
