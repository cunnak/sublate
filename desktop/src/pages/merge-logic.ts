export { localizeMergeNotice, matchMergeNoticeKey } from "../i18n/merge-notices";
/**
 * merge-logic.ts —— 合并页的纯逻辑层（Sublate Parity 批次 3 / #1 #7 #14）。
 * ---------------------------------------------------------------------------
 * 三条约定：
 *  1. 不 import react、不碰 window/document、不发 RPC。只吃后端原始载荷，
 *     吐渲染层要的形状；T3 用 vite 把它打成 ESM 做单测。
 *  2. 面向用户的文案一律返回 **i18n key**，调用方 `t(key, params)` 解析。
 *     代码行零裸中文，兜底文案住在 zh-CN.ts。
 *  3. 判据对齐后端真源：预检 = `core/merger.py:preflight`，
 *     估算 = `merger.py:estimate`，历史行 = `infra/repo.py:_merge_row` + `service.merge_list`。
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

/** 单元格取值：字符串去空白、有限数字转文本、其余折成空串（不抛、不吐出 [object Object]）。 */
function cellText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

/* ------------------------------------------------------------ 序列编辑（纯函数） */

/**
 * 把第 index 项挪 delta 格（-1 上移 / +1 下移）。越界一律原样返回，
 * 不抛错 —— 列表头尾的按钮会被禁用，但键盘快捷键仍可能打到这里。
 */
export function moveItem<T>(items: readonly T[], index: number, delta: number): T[] {
  const src = (items || []).slice();
  const from = Math.trunc(num(index));
  const step = Math.trunc(num(delta));
  if (!step || from < 0 || from >= src.length) return src;
  const to = from + step;
  if (to < 0 || to >= src.length) return src;
  const [moved] = src.splice(from, 1);
  src.splice(to, 0, moved);
  return src;
}

/** 移除第 index 项。越界原样返回。 */
export function removeItem<T>(items: readonly T[], index: number): T[] {
  const src = (items || []).slice();
  const at = Math.trunc(num(index));
  if (at < 0 || at >= src.length) return src;
  src.splice(at, 1);
  return src;
}

/** 倒序。新数组，不改入参。 */
export function reverseList<T>(items: readonly T[]): T[] {
  return (items || []).slice().reverse();
}

/** 清空。始终返回新数组，避免调用方拿到共享引用。 */
export function clearList<T>(): T[] {
  return [];
}

/* -------------------------------------------------------------------- 模式决策 */

export type MergeMode = "quick" | "precise";

export interface DecideModeInput {
  /** 后端 preflight.can_quick：可 copy 拼接。 */
  canQuick?: unknown;
  /** preflight.differences 的条数。 */
  differencesCount?: unknown;
  /** 用户在下拉里手选的模式；未选传 undefined/null/"auto"。 */
  userPicked?: unknown;
  count?: unknown;
}

export interface DecideModeResult {
  mode: MergeMode;
  /** 为什么是这个模式：i18n key。 */
  reason: string;
  /**
   * reason 的插值变量。调用方一律 `t(result.reason, result.params)` ——
   * 只传 key 会把 `{count}` 原样渲染给用户。无占位符的分支给空对象，不用 undefined。
   */
  params: Record<string, string | number>;
  /** 用户手选压过了自动判断。 */
  byUser: boolean;
}

/**
 * 模式裁决：用户手选优先；否则 can_quick 且零差异才走 quick。
 * 差异非零、或 can_quick 为假，一律 precise —— 与后端 warnings 的语义一致。
 */
export function decideMode(input?: DecideModeInput | null): DecideModeResult {
  const src = record(input);
  const picked = text(src.userPicked);
  if (picked === "quick" || picked === "precise") {
    return { mode: picked, reason: "merge.mode.reason.userPicked", params: {}, byUser: true };
  }
  if (src.count !== undefined && src.count !== null && src.count !== "") {
    const count = Number(src.count);
    if (Number.isFinite(count) && count >= 0 && count < 2) {
      return { mode: "precise", reason: "merge.mode.reason.tooFew", params: { count }, byUser: false };
    }
  }
  const diffs = Math.max(0, Math.trunc(num(src.differencesCount)));
  if (diffs > 0) {
    return { mode: "precise", reason: "merge.mode.reason.differences", params: { count: diffs }, byUser: false };
  }
  if (src.canQuick !== true) {
    return { mode: "precise", reason: "merge.mode.reason.notMergeable", params: {}, byUser: false };
  }
  return { mode: "quick", reason: "merge.mode.reason.quick", params: {}, byUser: false };
}

/* ------------------------------------------------------------------ 预检摘要 */

/** 差异表的一行：`label` 是规格名，`values` 是各文件的对比值（按文件顺序）。 */
export interface PreflightDifference {
  label: string;
  values: string[];
}

export interface PreflightSummary {
  count: number;
  missing: number;
  broken: number;
  totalBytes: number;
  totalText: string;
  /** 后端 target 的展示串，如 `1920×1080 · 30 fps`；缺失回落 i18n 兜底键。 */
  targetText: string;
  target: { width: number; height: number; fps: number };
  canQuick: boolean;
  /**
   * 规格差异明细，直接喂给差异表。后端 `merger.py:differences()` 的形状是
   * `[{ field, label, values: [{ name, value }] }]`；这里把 `values` 摊平成字符串
   * （对象取 `value`，缺失才回退 `name`），非数组/脏值折成空数组而不抛。
   */
  differences: PreflightDifference[];
  /** `differences.length` 的同义读数，保留给只显示计数的旧调用点。 */
  differencesCount: number;
  consistent: boolean;
  warnings: string[];
  checkedAt: string;
  params: { count: number; missing: number; broken: number; bytes: string };
}

/**
 * 差异项 values 的摊平：后端给 `[{ name, value }]`（带文件名），也可能给裸字符串。
 * 两种都认。对象取 `value`（真正的对比值）；只有 `value` 键整个不存在时才回退
 * `name` —— 值是空串就该是空串，拿文件名顶上会让差异表说假话。空值一律丢掉。
 */
function differenceValues(value: unknown): string[] {
  return list(value)
    .map((entry) => {
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const cell = record(entry);
        return Object.prototype.hasOwnProperty.call(cell, "value")
          ? cellText(cell.value)
          : cellText(cell.name);
      }
      return cellText(entry);
    })
    .filter((item) => item.length > 0);
}

/** raw.differences → 差异表行。非数组、缺 label、values 为空的行一律跳过（表里不出现半行）。 */
function preflightDifferences(value: unknown): PreflightDifference[] {
  return list(value)
    .map((entry) => {
      const row = record(entry);
      return { label: cellText(row.label), values: differenceValues(row.values) };
    })
    .filter((row) => row.label.length > 0 && row.values.length > 0);
}

/** preflight 原始载荷 → 页面顶部那一条摘要。缺字段全部折成 0 / 空，不抛。 */
export function summarizePreflight(raw: unknown): PreflightSummary {
  const src = record(raw);
  const target = record(src.target);
  const missing = list(src.missing).length;
  const broken = list(src.broken).length;
  const width = Math.trunc(num(target.width));
  const height = Math.trunc(num(target.height));
  const fps = num(target.fps);
  const targetText = width > 0 && height > 0 ? width + "×" + height + " · " + fps + " fps" : "";
  const totalText = text(src.total_bytes_text);
  const differences = preflightDifferences(src.differences);
  return {
    count: Math.trunc(num(src.count)),
    missing,
    broken,
    totalBytes: Math.trunc(num(src.total_bytes)),
    totalText,
    targetText,
    target: { width, height, fps },
    canQuick: src.can_quick === true,
    differences,
    differencesCount: differences.length,
    consistent: src.consistent === true,
    warnings: list(src.warnings)
      .map((item) => text(item))
      .filter((item) => item.length > 0),
    checkedAt: text(src.checked_at),
    params: { count: Math.trunc(num(src.count)), missing, broken, bytes: totalText },
  };
}

/* -------------------------------------------------------------------- 预估展示 */

export interface MergeEstimate {
  /** i18n key。 */
  text: string;
  params: { size: string; seconds: string };
  sizeText: string;
  secondsText: string;
  seconds: number;
  mode: MergeMode;
}

/**
 * `service.merge_preflight` 把 estimate 拆成 {quick, precise}；
 * 也兼容直接传单份 estimate 的旧形状。两种都缺就回落到估算中。
 */
export function formatEstimate(mode: MergeMode, estimate: unknown): MergeEstimate {
  const src = record(estimate);
  const branch = src[mode] !== undefined ? record(src[mode]) : src;
  const sizeText = text(branch.size_text);
  const secondsText = text(branch.seconds_text);
  const seconds = Math.trunc(num(branch.seconds));
  const secondsDisplay = seconds > 0 ? String(seconds) : "";
  const hasAny = sizeText.length > 0 || secondsDisplay.length > 0;
  return {
    text: hasAny ? "merge.preflight.estimate" : "merge.preflight.estimatePending",
    params: { size: sizeText, seconds: secondsDisplay },
    sizeText,
    secondsText,
    seconds,
    mode,
  };
}

/* -------------------------------------------------------------------- 历史列表 */

export interface MergeHistoryRow {
  id: string;
  name: string;
  mode: string;
  status: string;
  /** 后端 merge_list 追加的 exists：输出文件此刻还在不在磁盘上。 */
  exists: boolean;
  bytesText: string;
  createdAt: string;
  outputPath: string;
  error: string;
  fallbackUsed: boolean;
  items: number;
}

export interface MergeHistorySummary {
  rows: MergeHistoryRow[];
  total: number;
}

/** `service.merge_list` 载荷 → 历史表行。缺 exists 一律当"不在了"，不给假绿灯。 */
export function summarizeMergeHistory(raw: unknown): MergeHistorySummary {
  const src = record(raw);
  const rows = list(src.items).map((item) => {
    const row = record(item);
    const bytes = Math.trunc(num(row.bytes));
    return {
      id: text(row.id),
      name: text(row.name),
      mode: text(row.mode),
      status: text(row.status),
      exists: row.exists === true,
      bytesText: bytes > 0 ? String(bytes) : "",
      createdAt: text(row.created_at),
      outputPath: text(row.output_path),
      error: text(row.error),
      fallbackUsed: row.fallback_used === true,
      items: list(row.items).length || Math.trunc(num(row.items)),
    };
  });
  return { rows, total: Math.trunc(num(src.total)) || rows.length };
}

/**
 * 预检失效键：改了任何一项都必须重跑预检，否则界面会拿着旧结论说"可快速拼接"。
 * 是**常量数组**，直接当 useEffect 依赖用（调函数会让依赖每次都是新引用）。
 */
export const stalePreflightKeys: readonly string[] = [
  "paths",
  "size",
  "customWidth",
  "customHeight",
  "fps",
  "outDir",
  "outName",
];

/* ------------------------------------------------------------------ 任务进度 */

export interface MergeJobLike {
  status?: unknown;
  progress?: unknown;
  stage_code?: unknown;
  stage?: unknown;
  error_message?: unknown;
}

export interface JobProgressText {
  active: boolean;
  failed: boolean;
  done: boolean;
  /** 0–100 的整数。 */
  percent: number;
  /** 阶段文案的 i18n key。 */
  stageText: string;
  params: { percent: number };
}

/** 合并任务只认这 8 个阶段码；缺 stage_code 的旧后端回落到通用阶段。 */
export const MERGE_STAGE_LABELS: Record<string, string> = {
  queued: "merge.progress.queued",
  prepare_reencode: "merge.progress.prepare",
  concatenating: "merge.progress.concatenate",
  concat_fallback: "merge.progress.fallback",
  reencoding: "merge.progress.reencode",
  verify_output: "merge.progress.verify",
  done: "merge.progress.done",
  failed: "merge.progress.failed",
};

/** 任务快照 → 进度条要的三个读数。progress 是 0–1 的小数，转成 0–100。 */
export function jobProgressText(job?: MergeJobLike | null): JobProgressText {
  const src = record(job);
  const status = text(src.status);
  const code = text(src.stage_code);
  const failed = status === "failed" || status === "canceled";
  const done = status === "succeeded";
  const active = status === "queued" || status === "running";
  const raw = num(src.progress);
  const percent = done ? 100 : Math.max(0, Math.min(100, Math.round(raw * 100)));
  let key = MERGE_STAGE_LABELS[code] || "";
  if (!key) key = failed ? MERGE_STAGE_LABELS.failed : active ? MERGE_STAGE_LABELS.queued : MERGE_STAGE_LABELS.done;
  if (done) key = MERGE_STAGE_LABELS.done;
  return { active, failed, done, percent, stageText: key, params: { percent } };
}

/** 兼容 epoch 秒 / 毫秒与 ISO 时间串，输出本地 YYYY-MM-DD HH:mm:ss。 */
export function formatMergeTimestamp(raw: unknown): string {
  if (raw === null || raw === undefined || raw === "") return "";
  let d: Date | null = null;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    d = new Date(raw < 1e12 ? raw * 1000 : raw);
  } else {
    const str = String(raw).trim();
    if (!str) return "";
    const asNum = Number(str);
    if (/^\d+(\.\d+)?$/.test(str) && Number.isFinite(asNum)) {
      d = new Date(asNum < 1e12 ? asNum * 1000 : asNum);
    } else {
      const ms = Date.parse(str);
      d = Number.isFinite(ms) ? new Date(ms) : null;
    }
  }
  if (!d || !Number.isFinite(d.getTime())) return String(raw);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

export function formatMergeStamp(now: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  );
}
